import { createHash, randomUUID } from 'node:crypto'
import {
  PUBLIC_API_OPENAPI_DOCUMENT,
  MEMBER_WORK_ITEM_ORIGIN,
  DEFAULT_WORK_ITEM_TYPE,
  DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
  DEFAULT_WORK_ITEM_TYPE_ID,
  type ApiProblem,
  type CanonicalWorkItem,
  type PublicWorkItem,
  type AutomationTemplate,
  type AutomationValue,
  type CreatePublicWorkItemRequest,
  type CreateWorkItemInput,
  type ExternalWorkItemOrigin,
  type CustomFieldValue,
  type PublicWorkItemTemplate,
  type PublicWorkItemTypeCatalog,
  type ResolvedWorkItemConfiguration,
  type ImportDryRunReport,
  type ImportJob,
  type ImportJobProgress,
  type ImportReport,
  type ImportRowError,
  type UpdatePublicWorkItemRequest,
  type WorkItemSchedule,
  type WorkItemScheduleCalendarPolicy,
  createWorkItemTitleMatcher,
  haveSameWorkCalendarRules,
} from '@mukuroji/contracts'
import type { Hono } from 'hono'
import type { Context } from 'hono'
import { TenantAdministrationError } from '../../modules/tenant-administration'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { CognitoServiceError } from '../../modules/authentication'
import { ProjectDataError } from '../../modules/directory'
import { createMutationAuditContext, type MutationAuditContext } from '../../modules/audit/audit'
import {
  calculateWorkItemScheduleDurationDays,
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  createWorkItemAuthorizationChangedError,
  isTeamIssueNotFoundError,
  normalizeWorkItemSchedule,
  readAssignedProjectId,
  readTeamIssueAssigneeUserId,
  readWorkItemExpectedRevision,
  toTeamIssueResponseItem,
  type TeamIssueResponseItem,
  type WorkItemIdempotencyTransaction,
  type WorkItemAuthorizationSnapshot,
  WorkItemScheduleError,
} from '../../modules/work-items'
import {
  WorkspaceAccessError,
  type WorkspaceRole,
} from '../../modules/workspace-access/workspace-access'
import {
  CollaborationError,
  createProjectCollaborationEntityKey,
  createWorkItemCollaborationEntityKey,
} from '../../modules/collaboration/collaboration'
import { evaluateEnterpriseAccess } from '../../modules/enterprise-identity'
import { resolveConnectorStateStatus } from '../shared/connector-state-status'
import {
  WorkItemCompletionGateError,
  WorkflowRuleError,
  WorkItemConfigurationError,
  getWorkItemTypeCustomFieldDefinitions,
  previewWorkItemTypeChange,
  resolveWorkItemTypeWorkflow,
} from '../../modules/work-items/work-item-configuration'
import {
  createPublicCustomFieldDefinition,
  projectPublicWorkItemTypeChangePreview,
} from '../../modules/developer-platform/public-work-item-type-projection'
import { PlanningError } from '../../modules/planning'
import type {
  AuthenticatedDeveloperCredential,
  IdempotencyMutationToken,
} from '../../modules/developer-platform/application/ports'
import { readCredentialPrincipalKey } from '../../modules/developer-platform/credential-principal'
import {
  AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM,
  createAgentRunDeletionFences,
  createAgentRunMutationFenceExtension,
  prepareAgentRunCommentFence,
  type PublicWorkItemUpdateExtension,
} from '../shared/agent-run-access'
import {
  createDefaultSecretProtector,
} from '../../modules/developer-platform/adapter-out/shared/developer-platform-store'
import {
  ConnectorAuthorizationRuntime,
  createConnectorConflictRuntime,
  type ConnectorOAuthCallbackAuthorizer,
} from '../../modules/developer-platform/connector-authorization-runtime'
import {
  ConnectorRuntimeError,
  createOAuthConnectorRegistryFromEnvironment,
} from '../../modules/developer-platform/connector-oauth'
import {
  createConnectorRuntimeCache,
  loadConnectorRuntimeEnvironment,
} from '../../modules/developer-platform/connector-runtime-configuration'
import type { ConnectorProviderId } from '../../modules/developer-platform/connectors'
import {
  createSecretsManagerConnectorRuntimeSecretLoader,
} from '../../modules/developer-platform/adapter-out/secrets-manager/connector-runtime-secret-loader'
import {
  createDynamoDbConnectorOAuthStateStoreFromEnvironment,
} from '../../modules/developer-platform/adapter-out/dynamodb/connector-oauth-state-store'
import { ConnectorOAuthStateManager } from '../../modules/developer-platform/connector-oauth-state'
import {
  createDynamoDbConnectorSyncPersistenceFromEnvironment,
} from '../../modules/developer-platform/adapter-out/dynamodb/connector-sync-persistence'
import {
  ConnectorSyncEngine,
  toConnectorEventScheduleField,
  type ConnectorSyncHealthReporter,
  type ConnectorWorkItemGateway,
  type ConnectorWorkItemRejection,
  type ConnectorWorkItemSnapshot,
} from '../../modules/developer-platform/connector-sync-runtime'
import {
  createPublicApiRouter,
  PublicApiServiceError,
  type ConnectorAuthorizationService,
  type DeveloperManagementPrincipal,
  type PublicApiDependencies,
  type PublicImportSourceInput,
  type PublicMutationContext,
  type PublicWorkItemExportFilters,
  type PublicWorkItemService,
} from '../../modules/developer-platform/public-api'
import {
  previewWorkItemImport,
  WorkItemTransferError,
} from '../../modules/work-items/work-item-transfer'
import {
  evaluateWebhookEnterpriseTeamAccess,
} from '../../modules/developer-platform/webhook-authorization'
import {
  WorkItemImportError,
  createStoredWorkItemImportReport,
  createWorkItemImportJobId,
  requestWorkItemImportCancellation,
  stageWorkItemImport,
  type WorkItemImportExecution,
  type WorkItemImportWorkerDependencies,
} from '../../modules/work-items/work-item-import'
import { DocumentError } from '../../modules/documents'
import type { WorkItemImportLink } from '../../modules/work-items/work-item-import-structure'
import {
  applyWorkItemImportLink,
  readWorkItemImportRowAcceptanceCriteria,
  validateWorkItemImportLinks,
  type WorkItemImportLinkRow,
} from './work-item-import-links'
import {
  createWorkItemImportMemberMatcher,
  matchWorkItemImportPeople,
  namesImportMemberByDisplayName,
  toWorkItemImportMemberError,
} from './work-item-import-members'
import {
  readContributorAssignmentChange,
  withContributorAssignmentChange,
} from '../shared/work-item-contributors'
import { readNewWorkItemAcceptanceCriteria } from '../shared/work-item-acceptance-criteria'
import {
  automationDependencies,
  developerPlatformDependencies,
  initializeLegacyTenantAdministration,
  requireAppDependencies,
  workItemDependencies,
  workspaceDependencies,
} from '../shared/app-dependencies'
import {
  createCollaborationCommentAuthorizationConditionChecks,
  createTeamIssueAutomaticWatcherCandidates,
} from '../shared/collaboration-access'
import {
  type DeveloperAuthorizationRequirement,
  resolveDeveloperCredentialPrincipal,
  resolveDeveloperManagementPrincipal,
} from '../shared/developer-platform-access'
import {
  createCommentSearchDocument,
  projectWorkItemSearchDocumentBestEffort,
} from '../shared/document-access'
import {
  hasWorkItemApprovalCompletionTransitionConflict,
  prepareConfiguredUpdateWorkItem,
  readWorkItemCompletionGateStatus,
} from '../shared/file-approval-access'
import {
  getEffectiveProjectScopeAccessList,
  hasEnterpriseWorkspacePermission,
  type ProjectPrincipal,
  requireAssignedProjectPermission,
  requireTeamPermission,
  requireWorkspaceBusinessRead,
  requireWorkspaceBusinessWrite,
  selectTeamProjectScopeAccesses,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { createCanonicalPublicAskService } from './workspace-ask-routes'
import {
  deleteWorkspaceSearchDocumentBestEffort,
  projectWorkspaceSearchDocumentBestEffort,
  projectCreatedWorkItemSearchDocumentBestEffort,
  repairReplayedWorkItemSearchDocumentBestEffort,
} from '../shared/search-access'
import { isRecord, stableDigestStringify } from '../shared/value-guards'
import {
  createWorkItemAuthorizationSnapshot,
  createWorkItemIdempotencyTransaction,
  filterAccessibleTeamIssues,
  loadAuthorizedTeamIssue,
  normalizeTeamIssueInput,
  requireAssignedProjectAcceptsNewWorkItems,
} from '../shared/work-item-access'
import { createCanonicalPublicAttachmentService } from '../shared/public-attachment-access'
import { createCanonicalPublicDocumentService } from '../shared/public-document-access'
import { createCanonicalPublicRelationService } from '../shared/public-relation-access'
import { createCanonicalPublicWebLinkService } from '../shared/public-web-link-access'
import { createCanonicalPublicPlanningService } from './public-planning-service'
import { createCanonicalPublicAgentTelemetryService } from './public-agent-telemetry-service'
import { createCanonicalPublicDirectoryService } from '../shared/public-directory-access'
import { readTeamWorkItemHierarchy, readWorkItemHierarchyLinks } from '../shared/work-item-hierarchy'
import { readAcceptanceCriteriaChange } from '../shared/work-item-acceptance-criteria'
import {
  changesWorkItemSchedulePlacement,
  readWorkItemEffortChange,
  withWorkItemPlannedEffort,
} from '../shared/work-item-effort'
import {
  CREDENTIAL_WORKFLOW_RULE_PRINCIPAL,
  prepareConfiguredCreateWorkItem,
} from '../shared/work-item-configuration'
import { applySharedCalendarToSchedule, readWorkspaceWorkItemCalendarPolicy } from '../shared/workspace-calendar'
import {
  createDependencyFencedWorkItemAuthorizationSnapshot,
  rejectInternalWorkItemCreateFields,
  rejectInternalWorkItemUpdateFields,
} from '../shared/work-item-schedule'
import {
  enforceActiveTenantForWorkspace,
  projectAccessAllows,
  requireActiveWorkspaceAssignee,
  type TeamPermissionContext,
} from '../shared/workspace-access'

/** Workspace 横断 export の Team/page continuation です。 */
type WorkItemExportContinuation = {
  /** Continuation schema version です。 */
  version: 1
  /** 次に読む Team ID です。 */
  teamId: string
  /** Accessible Team 順序を current RBAC directory snapshot に束縛する digest です。 */
  teamSetDigest: string
  /** Team 内の次 Work Item page cursor です。 */
  workItemCursor?: string
}

const queueWebhookDelivery = (...args: Parameters<
  NonNullable<PublicApiDependencies['queueWebhookDelivery']>
>) => requireAppDependencies().developerPlatform.queueWebhookDelivery(...args)

/** Work Item authorization snapshot を安定化する再読込回数です。 */
const WORK_ITEM_AUTHORIZATION_SNAPSHOT_RETRY_LIMIT = 3

/**
 * Most relation and Collection clean-up writes one Work Item delete commits.
 *
 * DynamoDB allows 100 items per transaction; the rest are left for the delete itself, its audit,
 * idempotency, authorization, and the external link, Document, and Agent Run fences.
 */
const WORK_ITEM_DELETION_REFERENCE_CLEANUP_LIMIT = 80

async function requireWebhookTeamPermission(
  principal: WorkspacePrincipal,
  teamId: string,
) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    'ja',
    true,
  )
  const team = directory.teams.find((candidate) => candidate.id === teamId)

  if (!team) {
    throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
  }

  const teamProjectIds = new Set(team.projects.map((project) => project.id))
  const [projectAccesses, enterpriseSnapshot] = await Promise.all([
    workspaceDependencies.projectDirectory.getProjectAccessList(
      principal.directoryId,
      principal.userKey,
    ),
    principal.enterpriseAuthorizationEvaluation?.snapshot ??
      workspaceDependencies.enterpriseIdentity.read.getSnapshot(principal.directoryId),
  ])
  const legacyReadAllowed = projectAccesses
    .filter((projectAccess) => teamProjectIds.has(projectAccess.projectId))
    .some((projectAccess) => projectAccessAllows(projectAccess, 'viewer'))
  const access = evaluateWebhookEnterpriseTeamAccess({
    snapshot: enterpriseSnapshot,
    memberKey: principal.userKey,
    memberEmail: principal.workspaceMember.email,
    workspaceRole: principal.workspaceRole,
    cognitoGroupIds: principal.groups,
    currentSystemAdministrator: principal.isSystemAdmin,
    activeWorkspaceMember: principal.workspaceMemberStatus === 'active',
    activeTeam: true,
    activeProject: true,
    legacyReadAllowed,
    teamId,
  })
  if (access.allowed) {
    return
  }

  throw new ProjectDataError(
    403,
    'ProjectAccessDenied',
    `User "${principal.userKey}" cannot access team "${teamId}".`,
  )
}

/**
 * Export を一つの Team/GSI Query に制限し、次 page の store continuation を返します。
 *
 * @param principal - Workspace principal reading the export.
 * @param continuation - Store continuation of the previous page, if any.
 * @param limit - Largest number of Work Items in the page.
 * @param includeStructure - Whether rows keep contributors and acceptance criteria, as the
 *   structured export endpoint returns them.
 * @param filters - Team, Project, and field filters that narrow the export.
 * @returns The page and the continuation of the next one.
 */
async function readAccessibleWorkItemExportPage(
  principal: ProjectPrincipal,
  continuation: string | undefined,
  limit: number,
  includeStructure: boolean,
  filters: PublicWorkItemExportFilters = {},
) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja')
  const projectAccesses = principal.isSystemAdmin
    ? undefined
    : await getEffectiveProjectScopeAccessList(principal)
  const { teamId: teamFilter, ...fieldFilters } = filters
  // A Team or Project the caller cannot view yields an empty export, so the filter does not
  // reveal whether it exists.
  const contexts: TeamPermissionContext[] = directory.teams.flatMap((team) => {
    if (teamFilter !== undefined && team.id !== teamFilter) return []
    if (principal.isSystemAdmin) {
      return [{ team, directory } satisfies TeamPermissionContext]
    }
    const teamProjectAccesses = selectTeamProjectScopeAccesses(projectAccesses ?? [], team)
      .filter((access) => projectAccessAllows(access, 'viewer'))
    if (
      fieldFilters.assignedProjectId !== undefined &&
      !teamProjectAccesses.some((access) => access.projectId === fieldFilters.assignedProjectId)
    ) return []
    return teamProjectAccesses.length > 0
      ? [{ team, directory, projectAccesses: teamProjectAccesses } satisfies TeamPermissionContext]
      : []
  })
  if (contexts.length === 0) return { items: [], hasMore: false }

  const teamSetDigest = createHash('sha256')
    .update(contexts.map((context) => context.team.id).join('\0'))
    .digest('base64url')
  const decoded = decodeWorkItemExportContinuation(
    continuation,
    teamSetDigest,
  )
  const teamIndex = decoded
    ? contexts.findIndex((context) => context.team.id === decoded.teamId)
    : 0
  if (teamIndex < 0) {
    throw new PublicApiServiceError(
      400,
      'invalid_request',
      'Export cursor no longer matches the accessible Team set.',
    )
  }
  const context = contexts[teamIndex]!
  const accessibleProjectIds = principal.isSystemAdmin
    ? undefined
    : (context.projectAccesses ?? []).map((access) => access.projectId)
  const page = await workItemDependencies.teamIssues.getPublicWorkItemPage(
    principal.directoryId,
    context.team.id,
    {
      limit,
      ...(decoded?.workItemCursor ? { cursor: decoded.workItemCursor } : {}),
      ...(accessibleProjectIds ? { accessibleProjectIds } : {}),
      ...fieldFilters,
    },
  )
  const nextTeam = page.nextCursor ? context : contexts[teamIndex + 1]
  const nextContinuation = nextTeam
    ? encodeWorkItemExportContinuation({
        version: 1,
        teamId: nextTeam.team.id,
        teamSetDigest,
        ...(page.nextCursor ? { workItemCursor: page.nextCursor } : {}),
      })
    : undefined
  return {
    // The export lists only Work Items the administrator can view. The structured export keeps
    // contributors and acceptance criteria for a re-import; the original export keeps its closed
    // Work Item schema. Remaining effort and progress have their own endpoints and stay out of both.
    items: page.issues.map((issue) => {
      // A row stores only external origins; every export row names its origin (ADR 0148).
      const exported = {
        ...omitWorkItemExportExcludedFields(issue),
        origin: structuredClone(issue.origin ?? MEMBER_WORK_ITEM_ORIGIN),
      }
      return includeStructure ? exported : omitWorkItemStructureFields(exported)
    }),
    hasMore: nextContinuation !== undefined,
    ...(nextContinuation ? { nextContinuation } : {}),
  }
}

/** Work Item fields that export rows leave out. */
type WorkItemExportExcludedField =
  | 'remainingEffortMinutes'
  | 'progressPercent'

/**
 * Removes remaining effort and progress from a Work Item export row.
 *
 * @param workItem - Work Item read for the export page.
 * @returns The Work Item without the fields excluded from exports.
 */
function omitWorkItemExportExcludedFields<
  T extends { readonly [Field in WorkItemExportExcludedField]?: unknown },
>(workItem: T): Omit<T, WorkItemExportExcludedField> {
  const {
    remainingEffortMinutes: _remainingEffortMinutes,
    progressPercent: _progressPercent,
    ...exported
  } = workItem
  void _remainingEffortMinutes
  void _progressPercent
  return exported
}

/**
 * Removes contributor assignments and acceptance criteria from a Work Item export row, which the
 * closed Work Item schema of the original export endpoint does not list.
 *
 * @param workItem - Export row.
 * @returns The row without contributors and acceptance criteria.
 */
function omitWorkItemStructureFields<
  T extends { readonly contributorAssignments?: unknown; readonly acceptanceCriteria?: unknown },
>(workItem: T): Omit<T, 'contributorAssignments' | 'acceptanceCriteria'> {
  const {
    contributorAssignments: _contributorAssignments,
    acceptanceCriteria: _acceptanceCriteria,
    ...exported
  } = workItem
  void _contributorAssignments
  void _acceptanceCriteria
  return exported
}

function encodeWorkItemExportContinuation(value: WorkItemExportContinuation) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeWorkItemExportContinuation(
  value: string | undefined,
  teamSetDigest: string,
) {
  if (!value) return undefined
  try {
    const decoded = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    ) as Partial<WorkItemExportContinuation>
    if (
      decoded.version !== 1 ||
      decoded.teamSetDigest !== teamSetDigest ||
      typeof decoded.teamId !== 'string' ||
      !decoded.teamId ||
      (decoded.workItemCursor !== undefined &&
        (typeof decoded.workItemCursor !== 'string' || !decoded.workItemCursor))
    ) {
      throw new TypeError('Invalid export continuation.')
    }
    return decoded as WorkItemExportContinuation
  } catch {
    throw new PublicApiServiceError(
      400,
      'invalid_request',
      'Export cursor is invalid.',
    )
  }
}

function createForwardingClient<TClient extends object>(resolve: () => TClient): TClient {
  return new Proxy({} as TClient, {
    get(_target, property) {
      const client = resolve()
      const value = Reflect.get(client, property)
      return typeof value === 'function' ? value.bind(client) : value
    },
  })
}

async function authenticateDeveloperManagement(
  authorization: string,
  context: Context,
): Promise<DeveloperManagementPrincipal> {
  const accessToken = authorization.match(/^Bearer\s+(.+)$/iu)?.[1]?.trim()
  if (!accessToken) {
    throw new PublicApiServiceError(
      401,
      'authentication_required',
      'A Cognito Bearer token is required.',
    )
  }
  const principal = await authenticateWorkspacePrincipal(accessToken, undefined, context)
  const canAdminister = principal.isSystemAdmin ||
    (
      principal.enterprisePermissions !== undefined
        ? hasEnterpriseWorkspacePermission(principal, 'workspace.manage')
        : principal.workspaceRole === 'owner' || principal.workspaceRole === 'admin'
    )
  return {
    workspaceId: principal.directoryId,
    userId: principal.userKey,
    capabilities: {
      canManageCredentials: canAdminister,
      canManageWebhooks: canAdminister,
      canManageIntegrations: canAdminister,
      canImport: canAdminister,
      canExport: canAdminister,
    },
    personalCredentialEligibility: resolvePersonalCredentialEligibility(principal),
  }
}

/**
 * Decides whether a member's own access lets them issue a personal API key. It mirrors the
 * `work-items.write` rule that guards issuance in Enterprise-managed Workspaces.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns Eligibility before the Workspace policy is applied.
 */
function resolvePersonalCredentialEligibility(
  principal: WorkspacePrincipal,
): NonNullable<DeveloperManagementPrincipal['personalCredentialEligibility']> {
  if (principal.isSystemAdmin) return 'eligible'
  if (principal.workspaceRole === 'guest') return 'guest'
  if (
    principal.enterprisePermissions !== undefined &&
    !hasEnterpriseWorkspacePermission(principal, 'work-items.write')
  ) return 'missing-permission'
  return 'eligible'
}

/**
 * Authorizes a Work Item mutation between two reads of the Planning authorization revision, retrying
 * when access changed in between, and captures the snapshot the commit fences.
 *
 * @param workspaceId - Workspace of the credential.
 * @param resolvePrincipal - Resolves the caller.
 * @param authorize - Checks the caller's access and returns what the mutation needs.
 * @returns The principal, the authorized value, and the authorization snapshot.
 */
export async function resolveStableWorkItemAuthorization<T>(
  workspaceId: string,
  resolvePrincipal: () => Promise<WorkspacePrincipal>,
  authorize: (principal: WorkspacePrincipal) => Promise<T>,
) {
  for (
    let attempt = 0;
    attempt < WORK_ITEM_AUTHORIZATION_SNAPSHOT_RETRY_LIMIT;
    attempt += 1
  ) {
    const planningRevision = await workItemDependencies.planning.getAuthorizationRevision(workspaceId)
    let authorization:
      | { ok: true; principal: WorkspacePrincipal; value: T }
      | { ok: false; error: unknown }
    try {
      const principal = await resolvePrincipal()
      authorization = {
        ok: true,
        principal,
        value: await authorize(principal),
      }
    } catch (error) {
      authorization = { ok: false, error }
    }
    if (await workItemDependencies.planning.getAuthorizationRevision(workspaceId) !== planningRevision) {
      continue
    }
    if (!authorization.ok) throw authorization.error
    return {
      principal: authorization.principal,
      value: authorization.value,
      authorizationSnapshot: createWorkItemAuthorizationSnapshot(
        authorization.principal,
        planningRevision,
      ),
    }
  }
  throw createWorkItemAuthorizationChangedError()
}

function createPublicMutationAuditContext(
  principal: WorkspacePrincipal,
  context: PublicMutationContext,
  request: {
    method: string
    path: string
    body: unknown
    query?: Record<string, string>
  },
): MutationAuditContext {
  return createMutationAuditContext({
    workspaceId: principal.directoryId,
    actor: {
      id: principal.actorId,
      kind: 'user',
      displayName: principal.userKey,
    },
    idempotencyKey: context.idempotencyKey,
    ...(context.correlationId ? { correlationId: context.correlationId } : {}),
    request,
    source: {
      kind: 'api',
      requestId: context.requestId,
      method: request.method,
      route: request.path,
    },
  })
}

/** Top-level fields admitted by the closed public Work Item response schema. */
const PUBLIC_WORK_ITEM_RESPONSE_FIELDS = [
  'schemaVersion',
  'revision',
  'id',
  'teamId',
  'title',
  'description',
  'assignedProjectId',
  'assigneeUserId',
  'assigneeEmail',
  'assigneeName',
  'dueDate',
  'schedule',
  'priority',
  'creatorMemberKey',
  'workflowStatusId',
  'workItemTypeId',
  'statusCategory',
  'workflowSchemaVersion',
  'customFieldValues',
  'relationIds',
  'createdAt',
  'updatedAt',
  'source',
  'origin',
] satisfies readonly (keyof PublicWorkItem)[]

/**
 * Projects one canonical Work Item onto the closed public response schema.
 *
 * @param workItem - Internal canonical Work Item containing optional server-only fields.
 * @returns Detached public response without causal, archive, intake, or approval state.
 */
export function projectPublicWorkItem(workItem: CanonicalWorkItem): PublicWorkItem {
  return {
    schemaVersion: workItem.schemaVersion,
    revision: workItem.revision,
    id: workItem.id,
    teamId: workItem.teamId,
    title: workItem.title,
    ...(workItem.description === undefined ? {} : { description: workItem.description }),
    ...(workItem.assignedProjectId === undefined
      ? {}
      : { assignedProjectId: workItem.assignedProjectId }),
    assigneeUserId: workItem.assigneeUserId,
    ...(workItem.assigneeEmail === undefined
      ? {}
      : { assigneeEmail: workItem.assigneeEmail }),
    ...(workItem.assigneeName === undefined ? {} : { assigneeName: workItem.assigneeName }),
    dueDate: workItem.dueDate,
    schedule: projectPublicWorkItemSchedule(workItem.schedule),
    priority: workItem.priority,
    creatorMemberKey: workItem.creatorMemberKey,
    workflowStatusId: workItem.workflowStatusId,
    workItemTypeId: workItem.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID,
    statusCategory: workItem.statusCategory,
    workflowSchemaVersion: workItem.workflowSchemaVersion,
    customFieldValues: structuredClone(workItem.customFieldValues),
    relationIds: [...workItem.relationIds],
    createdAt: workItem.createdAt,
    updatedAt: workItem.updatedAt,
    source: workItem.source,
    origin: structuredClone(workItem.origin ?? MEMBER_WORK_ITEM_ORIGIN),
  }
}

/**
 * Projects a canonical schedule without forwarding future internal schedule properties.
 *
 * @param schedule - Canonical Work Item schedule.
 * @returns Detached schedule limited to the public schedule union.
 */
function projectPublicWorkItemSchedule(
  schedule: CanonicalWorkItem['schedule'],
): CanonicalWorkItem['schedule'] {
  // The v1 schema has no calendar source; an update with the same rules keeps it (ADR 0058).
  const calendarPolicy = {
    timeZone: schedule.calendarPolicy.timeZone,
    workingWeekdays: [...schedule.calendarPolicy.workingWeekdays],
    holidays: [...schedule.calendarPolicy.holidays],
  }
  const plannedEffort = schedule.plannedEffortMinutes === undefined
    ? {}
    : { plannedEffortMinutes: schedule.plannedEffortMinutes }
  switch (schedule.mode) {
    case 'unscheduled':
      return { mode: schedule.mode, calendarPolicy, ...plannedEffort }
    case 'due-date':
      return {
        mode: schedule.mode,
        calendarPolicy,
        dueDate: schedule.dueDate,
        ...plannedEffort,
      }
    case 'date-range':
      return {
        mode: schedule.mode,
        calendarPolicy,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        durationDays: schedule.durationDays,
        ...plannedEffort,
      }
    case 'milestone':
      return {
        mode: schedule.mode,
        calendarPolicy,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        durationDays: schedule.durationDays,
        ...plannedEffort,
      }
  }
}

/**
 * Sanitizes an adapter-produced Work Item receipt before it is stored for replay.
 *
 * @param value - Unknown adapter response body.
 * @returns Detached object containing only public Work Item response fields.
 */
function projectPublicWorkItemReceiptBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new PublicApiServiceError(
      503,
      'temporarily_unavailable',
      'The Work Item mutation produced an invalid replay receipt.',
      true,
    )
  }
  const projected: Record<string, unknown> = {}
  for (const field of PUBLIC_WORK_ITEM_RESPONSE_FIELDS) {
    if (field === 'schedule') continue
    if (value[field] !== undefined) projected[field] = structuredClone(value[field])
  }
  // A canonical row stores only external origins, so a replay supplies the member default (ADR 0148).
  if (projected.origin === undefined) projected.origin = structuredClone(MEMBER_WORK_ITEM_ORIGIN)
  if (value.schedule !== undefined) {
    try {
      projected.schedule = projectPublicWorkItemSchedule(
        normalizeWorkItemSchedule(value.schedule),
      )
    } catch {
      throw new PublicApiServiceError(
        503,
        'temporarily_unavailable',
        'The Work Item mutation produced an invalid replay receipt.',
        true,
      )
    }
  }
  return projected
}

/**
 * Creates an atomic public Work Item receipt transaction with response allowlisting.
 *
 * @param workspaceId - Workspace that owns the idempotency reservation.
 * @param token - Public API idempotency reservation token.
 * @param createReceipt - Optional wrapper that embeds the allowlisted Work Item in a larger response with its own status.
 * @returns Transaction contribution that cannot persist internal Work Item fields.
 */
function createPublicWorkItemIdempotencyTransaction(
  workspaceId: string,
  token: IdempotencyMutationToken | undefined,
  createReceipt?: (workItem: Record<string, unknown>) => { status: 200 | 201; body: unknown },
): WorkItemIdempotencyTransaction | undefined {
  const transaction = createWorkItemIdempotencyTransaction(workspaceId, token)
  if (transaction === undefined) return undefined
  return {
    async prepare(response) {
      if (response.status !== 200) return transaction.prepare(response)
      const workItem = projectPublicWorkItemReceiptBody(response.body)
      return transaction.prepare(createReceipt ? createReceipt(workItem) : { status: 200, body: workItem })
    },
  }
}

/**
 * Canonical Work Item を一度だけ materialize する identity です。
 */
export type IdempotentWorkItemCreate = {
  /** Request identity と payload から決まる deterministic Work Item ID です。 */
  issueId: string
  /** Team、row payload、idempotency identity の SHA-256 digest です。 */
  requestDigest: string
}

/** Work Item create input that may leave out its schedule to use the Workspace working calendar. */
type PublicCreateWorkItemInput = Omit<CreateWorkItemInput, 'schedule'> & {
  /** Complete schedule; the Workspace working calendar is used when it is left out. */
  schedule?: CreateWorkItemInput['schedule']
  /** Deadline of a Work Item created without a schedule. */
  dueDate?: string
}

/**
 * Rejects internal fields of a public create input.
 *
 * `dueDate` is a create field of the Public API, used only when the schedule is left out, so it is
 * set aside before the shared check that rejects a written `dueDate`.
 *
 * @param input - Create input from the client.
 */
function rejectInternalPublicCreateWorkItemFields(input: PublicCreateWorkItemInput): void {
  const { dueDate: _dueDate, ...fields } = input
  rejectInternalWorkItemCreateFields(fields)
}

/**
 * Gives a Work Item created without a schedule the Workspace working calendar.
 *
 * The Workspace calendar is read only when the schedule is left out, so a complete schedule is
 * stored as sent. The new schedule is due on `dueDate`, or unscheduled without one.
 *
 * @param directoryId - Workspace directory that owns the new Work Item.
 * @param teamId - Team of the new Work Item.
 * @param input - Create input from the client.
 * @param keepScheduleCalendar - Whether a given schedule keeps its calendar as it is, for import rows
 *   whose calendar was pinned when the job was staged.
 * @returns The input with a complete canonical schedule and no `dueDate`.
 */
async function completePublicCreateWorkItemSchedule(
  directoryId: string,
  teamId: string,
  input: PublicCreateWorkItemInput,
  keepScheduleCalendar = false,
): Promise<CreateWorkItemInput> {
  const { schedule, dueDate, ...fields } = input
  const projectId = typeof input.assignedProjectId === 'string' && input.assignedProjectId.trim()
    ? input.assignedProjectId.trim()
    : undefined
  if (schedule && keepScheduleCalendar) return { ...fields, schedule }
  if (schedule) {
    return {
      ...fields,
      schedule: await applySharedCalendarToSchedule(directoryId, { teamId, ...(projectId ? { projectId } : {}) }, schedule),
    }
  }
  const calendarPolicy = await readWorkspaceWorkItemCalendarPolicy(
    directoryId,
    { teamId, ...(projectId ? { projectId } : {}) },
  )
  return {
    ...fields,
    schedule: dueDate === undefined
      ? { mode: 'unscheduled', calendarPolicy }
      : { mode: 'due-date', dueDate, calendarPolicy },
  }
}

/**
 * Keeps a Work Item on the shared calendar when a Public API update sends the same calendar rules.
 *
 * The v1 schema cannot carry `calendarSource`, so a client that sends back the schedule it read
 * would otherwise turn the Work Item into one with its own calendar (ADR 0058).
 *
 * @param schedule - Schedule the update writes.
 * @param stored - Schedule stored before the update.
 * @returns The schedule, marked as shared when the stored one was shared with the same rules.
 */
function keepSharedCalendarSource<TSchedule extends { calendarPolicy: WorkItemScheduleCalendarPolicy }>(
  schedule: TSchedule,
  stored: WorkItemSchedule,
): TSchedule {
  if (
    stored.calendarPolicy.calendarSource !== 'shared' ||
    schedule.calendarPolicy.calendarSource === 'shared' ||
    !haveSameWorkCalendarRules(schedule.calendarPolicy, stored.calendarPolicy)
  ) {
    return schedule
  }
  return { ...schedule, calendarPolicy: { ...schedule.calendarPolicy, calendarSource: 'shared' } }
}

/**
 * Creates a Work Item through the canonical Public API create path.
 *
 * @param principal - Member who creates the Work Item.
 * @param teamId - Team of the new Work Item.
 * @param input - Create input.
 * @param context - Request identity of the mutation.
 * @param requestPath - Path recorded in the audit context.
 * @param idempotentCreate - Deterministic identity of a replayable create.
 * @param authorizationSnapshot - Authorization the create is fenced on.
 * @param keepScheduleCalendar - Whether a given schedule keeps its calendar instead of taking the
 *   target's shared calendar.
 * @param importedOrigin - External origin an import row carried over; only the import worker passes it.
 * @returns The created Work Item.
 */
async function createCanonicalPublicWorkItem(
  principal: WorkspacePrincipal,
  teamId: string,
  input: PublicCreateWorkItemInput,
  context: PublicMutationContext,
  requestPath: string,
  idempotentCreate?: IdempotentWorkItemCreate,
  authorizationSnapshot?: WorkItemAuthorizationSnapshot,
  keepScheduleCalendar = false,
  importedOrigin?: ExternalWorkItemOrigin,
) {
  rejectInternalPublicCreateWorkItemFields(input)
  requireWorkspaceBusinessWrite(principal)
  const permission = await requireTeamPermission(principal, teamId, 'member')
  const body = normalizeTeamIssueInput(
    await completePublicCreateWorkItemSchedule(principal.directoryId, teamId, input, keepScheduleCalendar),
    permission.team,
  )
  const newWorkItemProjectFence = await requireAssignedProjectAcceptsNewWorkItems(
    principal.directoryId,
    permission.team,
    readAssignedProjectId(body.assignedProjectId),
  )
  requireAssignedProjectPermission(
    principal,
    permission,
    readAssignedProjectId(body.assignedProjectId),
    'member',
  )
  const resolvedConfiguration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
    principal.directoryId,
    teamId,
  )
  const configuredBody = await prepareConfiguredCreateWorkItem(
    principal.directoryId,
    teamId,
    body,
    resolvedConfiguration,
    CREDENTIAL_WORKFLOW_RULE_PRINCIPAL,
  )
  const assigneeUserId = readTeamIssueAssigneeUserId(configuredBody)
  await requireActiveWorkspaceAssignee(principal.directoryId, assigneeUserId)
  // Only an import supplies contributors: the Public API create body does not accept them.
  const contributorChange = await readContributorAssignmentChange(
    principal.directoryId,
    configuredBody,
    resolvedConfiguration,
    [],
  )
  const response = await workItemDependencies.teamIssues.createTeamIssue(
    principal.directoryId,
    teamId,
    {
      ...configuredBody,
      assigneeUserId,
      ...withContributorAssignmentChange(configuredBody, contributorChange),
      acceptanceCriteria: readNewWorkItemAcceptanceCriteria(configuredBody.acceptanceCriteria),
      ...(idempotentCreate
        ? {
            idempotentIssueId: idempotentCreate.issueId,
            idempotentRequestDigest: idempotentCreate.requestDigest,
          }
        : {}),
      authorizationSnapshot,
      ...newWorkItemProjectFence,
      ...(importedOrigin ? { importedOrigin } : {}),
    },
    principal.userKey,
    createPublicMutationAuditContext(principal, context, {
      method: 'POST',
      path: requestPath,
      body: { teamId, ...input },
    }),
  )
  // A replay is repaired from the row stored now instead of writing no relations, so it restores
  // a projection the first send missed without erasing what changed since.
  await projectCreatedWorkItemSearchDocumentBestEffort(
    principal.directoryId,
    response.issue,
    response.idempotentReplay === true,
    'Public Work Item creation',
    context.requestId,
  )
  return response.issue
}

/**
 * Drops the template reference from a Public API create request and applies the default priority.
 *
 * @param input - Create request without its Team.
 * @returns Create input that ignores the template.
 */
function withoutPublicWorkItemTemplate(
  input: Omit<CreatePublicWorkItemRequest, 'teamId'>,
): PublicCreateWorkItemInput {
  const { templateId: _templateId, priority, ...fields } = input
  return { ...fields, priority: priority ?? 'medium' }
}

/**
 * Tells whether the Work Item with a deterministic create ID already exists.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param teamId - Team that would own the Work Item.
 * @param workItemId - Deterministic Work Item ID of the create request.
 * @returns Whether an earlier attempt already committed the Work Item.
 */
async function publicWorkItemExists(workspaceId: string, teamId: string, workItemId: string): Promise<boolean> {
  try {
    await workItemDependencies.teamIssues.getTeamIssueDetail(workspaceId, teamId, workItemId, {
      consistentIssueRead: true,
      includeEvents: false,
    })
    return true
  } catch (error) {
    if (isTeamIssueNotFoundError(error)) return false
    throw error
  }
}

/**
 * Applies the named template to a Public API create, unless an earlier attempt already committed it.
 *
 * A retry whose idempotency receipt was lost must still reach the storage adapter, which returns the
 * stored Work Item. When the template was disabled or deleted since then, the retry goes on without it;
 * the Work Item ID and request digest come from the request as sent, so the stored Work Item still matches.
 *
 * @param workspaceId - Workspace that owns the template.
 * @param teamId - Team that would own the Work Item.
 * @param input - Create request without its Team.
 * @param workItemId - Deterministic Work Item ID of the create request.
 * @returns Create input with the template's values filled in where it still applies.
 * @throws PublicApiServiceError (404) when a new create names an unusable template.
 */
async function applyPublicWorkItemTemplateForCreate(
  workspaceId: string,
  teamId: string,
  input: Omit<CreatePublicWorkItemRequest, 'teamId'>,
  workItemId: string,
): Promise<PublicCreateWorkItemInput> {
  if (input.templateId === undefined) return withoutPublicWorkItemTemplate(input)
  try {
    return await applyPublicWorkItemTemplate(workspaceId, teamId, input)
  } catch (error) {
    if (
      error instanceof PublicApiServiceError &&
      error.status === 404 &&
      await publicWorkItemExists(workspaceId, teamId, workItemId)
    ) {
      return withoutPublicWorkItemTemplate(input)
    }
    throw error
  }
}

/**
 * Fills a Public API create body from the Work Item template it names.
 *
 * Values sent in the body win. The template fills an omitted description, Work Item Type, workflow
 * status, and priority, puts its custom field values under the sent ones, and turns its acceptance
 * criteria into new unmet criteria. A template's assignee, Project, Team, and schedule are not used:
 * the body sets them. The merged values are validated by the regular create path.
 *
 * @param workspaceId - Workspace of the credential.
 * @param teamId - Team that will own the Work Item.
 * @param input - Validated create body without its Team ID.
 * @returns The create input with the template applied and no `templateId`.
 * @throws PublicApiServiceError (404) when the template is missing, disabled, not a Work Item
 * template, or bound to another Team.
 */
async function applyPublicWorkItemTemplate(
  workspaceId: string,
  teamId: string,
  input: Omit<CreatePublicWorkItemRequest, 'teamId'>,
): Promise<PublicCreateWorkItemInput> {
  const { templateId, priority, ...fields } = input
  if (templateId === undefined) return withoutPublicWorkItemTemplate(input)
  const template = await automationDependencies.ruleTemplates.getTemplate(workspaceId, templateId)
  if (!template || !isPublicWorkItemTemplateFor(template, teamId)) {
    throw new PublicApiServiceError(404, 'not_found', 'The Work Item template was not found for this Team.')
  }
  const payload = template.payload
  const templateFieldValues = readTemplateCustomFieldValues(payload.customFieldValues)
  return {
    ...fields,
    ...(fields.description === undefined && payload.description !== undefined
      ? { description: payload.description }
      : {}),
    ...(fields.workItemTypeId === undefined && payload.workItemTypeId !== undefined
      ? { workItemTypeId: payload.workItemTypeId }
      : {}),
    ...(fields.workflowStatusId === undefined && payload.workflowStatusId !== undefined
      ? { workflowStatusId: payload.workflowStatusId }
      : {}),
    priority: priority ?? payload.priority ?? 'medium',
    ...(templateFieldValues === undefined
      ? {}
      : { customFieldValues: { ...templateFieldValues, ...fields.customFieldValues } }),
    ...(payload.acceptanceCriteria === undefined || payload.acceptanceCriteria.length === 0
      ? {}
      : { acceptanceCriteria: payload.acceptanceCriteria.map((text) => ({ text })) }),
  }
}

/**
 * Tells whether a template is an enabled Work Item template that may create Work Items in a Team.
 *
 * @param template - Current template version.
 * @param teamId - Team that would own the Work Item.
 * @returns Whether the template can be offered and used for the Team.
 */
function isPublicWorkItemTemplateFor(
  template: AutomationTemplate,
  teamId: string,
): template is Extract<AutomationTemplate, { kind: 'work-item' }> {
  return template.kind === 'work-item' &&
    template.enabled &&
    // A Team-owned template serves only its own Team (ADR 0087).
    (template.ownerTeamId === undefined || template.ownerTeamId === teamId) &&
    (template.payload.teamId === undefined || template.payload.teamId === teamId)
}

/**
 * Reads template custom field values as Work Item custom field values.
 *
 * The create path then checks them against the Team's field definitions as it does for a body.
 *
 * @param values - Template custom field values, if any.
 * @returns Values keyed by field ID, or undefined when the template has none.
 * @throws PublicApiServiceError (409) when a value has no custom field value shape.
 */
function readTemplateCustomFieldValues(
  values: Readonly<Record<string, AutomationValue>> | undefined,
): Record<string, CustomFieldValue> | undefined {
  if (values === undefined) return undefined
  const result: Record<string, CustomFieldValue> = {}
  for (const [fieldId, value] of Object.entries(values)) {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
    ) {
      result[fieldId] = value
    } else {
      throw new PublicApiServiceError(
        409,
        'conflict',
        `The Work Item template has an invalid value for custom field "${fieldId}".`,
      )
    }
  }
  return result
}

/**
 * Lists the Work Item templates a Team can create from, for the Public API catalog.
 *
 * Templates are Workspace business data, so a principal that cannot read them, such as a guest,
 * gets an empty list, as `GET /api/automation/templates` would refuse it.
 *
 * @param principal - Principal the catalog is for.
 * @param teamId - Team the catalog is for.
 * @returns Enabled Work Item templates for the Team, by name.
 */
async function listPublicWorkItemTemplates(
  principal: WorkspacePrincipal,
  teamId: string,
): Promise<PublicWorkItemTemplate[]> {
  try {
    requireWorkspaceBusinessRead(principal)
  } catch (error) {
    if (error instanceof WorkspaceAccessError) return []
    throw error
  }
  const templates = await automationDependencies.ruleTemplates.listTemplates(principal.directoryId)
  return templates
    .filter((template) => isPublicWorkItemTemplateFor(template, teamId))
    .sort((first, second) => first.name.localeCompare(second.name) || first.id.localeCompare(second.id))
    .map((template) => ({
      id: template.id,
      version: template.version,
      name: template.name,
      title: template.payload.title,
      ...(template.payload.description === undefined ? {} : { description: template.payload.description }),
      ...(template.payload.workItemTypeId === undefined ? {} : { workItemTypeId: template.payload.workItemTypeId }),
      ...(template.payload.workflowStatusId === undefined ? {} : { workflowStatusId: template.payload.workflowStatusId }),
      ...(template.payload.priority === undefined ? {} : { priority: template.payload.priority }),
      acceptanceCriteria: [...(template.payload.acceptanceCriteria ?? [])],
    }))
}

/**
 * Builds the authorized, creation-oriented Work Item Type catalog for one Team.
 *
 * @param teamId - Team whose configuration was resolved.
 * @param resolvedConfiguration - Effective Team or inherited Work Item configuration.
 * @param accessibleProjectIds - Project IDs visible to the requesting principal, or undefined for unrestricted access.
 * @returns Active Work Item Types with their workflow statuses and public field definitions.
 */
function createPublicWorkItemTypeCatalog(
  teamId: string,
  resolvedConfiguration: ResolvedWorkItemConfiguration,
  accessibleProjectIds: ReadonlySet<string> | undefined,
): PublicWorkItemTypeCatalog {
  const configuration = resolvedConfiguration.configuration
  const types = [...(configuration.workItemTypes ?? [])]
  if (!types.some((type) => type.id === DEFAULT_WORK_ITEM_TYPE_ID)) {
    types.push(DEFAULT_WORK_ITEM_TYPE)
  }

  return {
    teamId,
    configurationRevision: configuration.revision,
    workItemTypes: types
      .filter((type) => type.status === 'active')
      .sort((first, second) => first.sortOrder - second.sortOrder || first.name.localeCompare(second.name))
      .map((type) => {
        const workflow = resolveWorkItemTypeWorkflow(configuration, type.id)
        const typeRequiredFieldIds = new Set(type.requiredCustomFieldIds)
        const customFields = getWorkItemTypeCustomFieldDefinitions(configuration, type.id)
          .flatMap((definition) => {
            const publicDefinition = createPublicCustomFieldDefinition(
              definition,
              typeRequiredFieldIds.has(definition.id),
              accessibleProjectIds,
            )
            return publicDefinition ? [publicDefinition] : []
          })
        return {
          id: type.id,
          name: type.name,
          ...(type.description === undefined ? {} : { description: type.description }),
          defaultWorkflowId: workflow.id,
          workflow: {
            id: workflow.id,
            name: workflow.name,
            initialStatusId: workflow.initialStatusId,
            // The Public API status schema is closed, so only its documented fields cross the boundary.
            statuses: workflow.statuses.map((status) => ({
              id: status.id,
              name: status.name,
              category: status.category,
              sortOrder: status.sortOrder,
              ...(status.color === undefined ? {} : { color: status.color }),
            })),
          },
          customFields,
        }
      }),
  }
}

/** Options for a public Work Item update shared by PATCH and Agent Run start. */
export type CanonicalPublicWorkItemUpdateOptions = {
  /** Request recorded in the audit context of the update. */
  auditRequest: {
    /** HTTP method. */
    method: string
    /** Request path. */
    path: string
    /** Query parameters. */
    query?: Record<string, string>
    /** Request body. */
    body: unknown
  }
  /** Agent Run writes committed atomically with the update. */
  extension?: PublicWorkItemUpdateExtension
  /** Whether the caller is an agent fenced by its Agent Run, which may only mark acceptance criteria met or unmet. */
  agentFenced?: boolean
}

/**
 * Updates a canonical Work Item for a developer credential with current RBAC,
 * configuration validation, revision CAS, and an atomic idempotency receipt.
 *
 * @param credential - Authenticated developer credential.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Updated Work Item.
 * @param input - Validated public patch.
 * @param mutationContext - Request and idempotency identifiers.
 * @param idempotency - Idempotency reservation token.
 * @param options - Audit request and optional Agent Run extension.
 * @returns The updated canonical Work Item and the authorized principal.
 */
export async function updateCanonicalPublicWorkItem(
  credential: AuthenticatedDeveloperCredential,
  teamId: string,
  workItemId: string,
  input: UpdatePublicWorkItemRequest,
  mutationContext: PublicMutationContext,
  idempotency: IdempotencyMutationToken | undefined,
  options: CanonicalPublicWorkItemUpdateOptions,
): Promise<{
  /** Updated canonical Work Item. */
  issue: TeamIssueResponseItem
  /** Principal authorized for the update. */
  principal: WorkspacePrincipal
}> {
  rejectInternalWorkItemUpdateFields(input)
  // An estimate sent on its own is written into the stored schedule, so the request body does not
  // depend on the dates the client read and a retry under the same key stays the same request.
  const { plannedEffortMinutes, ...scheduleInput } = input
  const authorization = await resolveStableWorkItemAuthorization(
    credential.workspaceId,
    async () => await resolveDeveloperCredentialPrincipal(credential, {
      permission: 'work-items.write',
      teamId,
      evaluateProjectScopes: true,
    }),
    async (principal) => {
      requireWorkspaceBusinessWrite(principal)
      const permission = await requireTeamPermission(principal, teamId, 'member')
      const normalized = normalizeTeamIssueInput(scheduleInput, permission.team)
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        workItemId,
        { consistentIssueRead: true, includeEvents: false },
      )
      const updated = plannedEffortMinutes === undefined
        ? normalized
        : { ...normalized, schedule: withWorkItemPlannedEffort(detail.issue.schedule, plannedEffortMinutes) }
      const body = updated.schedule === undefined
        ? updated
        : { ...updated, schedule: keepSharedCalendarSource(updated.schedule, detail.issue.schedule) }
      requireAssignedProjectPermission(
        principal,
        permission,
        detail.issue.assignedProjectId,
        'member',
      )
      requireAssignedProjectPermission(
        principal,
        permission,
        readAssignedProjectId(body.assignedProjectId),
        'member',
      )
      const dependencyAuthorizationSnapshot =
        'schedule' in body &&
          body.schedule !== undefined &&
          // An estimate-only change moves no date, so it needs no dependency confirmation.
          changesWorkItemSchedulePlacement(body.schedule, detail.issue.schedule)
          ? await createDependencyFencedWorkItemAuthorizationSnapshot(
              principal,
              teamId,
              workItemId,
            )
          : undefined
      return { body, detail, dependencyAuthorizationSnapshot }
    },
  )
  const { principal, authorizationSnapshot } = authorization
  const { body, detail, dependencyAuthorizationSnapshot } = authorization.value
  if (
    dependencyAuthorizationSnapshot &&
    dependencyAuthorizationSnapshot.planningRevision !==
      authorizationSnapshot.planningRevision
  ) {
    throw createWorkItemAuthorizationChangedError()
  }
  const expectedRevision = readWorkItemExpectedRevision(body.expectedRevision)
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
    CREDENTIAL_WORKFLOW_RULE_PRINCIPAL,
    // Marks bypass the normalized body, so the completion Gate reads them from the request.
    'acceptanceCriteriaMarks' in input ? { acceptanceCriteriaMarks: input.acceptanceCriteriaMarks } : {},
  )
  if ('assigneeUserId' in configuredBody) {
    await requireActiveWorkspaceAssignee(
      principal.directoryId,
      readTeamIssueAssigneeUserId(configuredBody),
    )
  }
  // Marks are resolved into a replacement list here and never reach the adapter.
  const bodyWithMarks: typeof configuredBody & { acceptanceCriteriaMarks?: unknown } = configuredBody
  const { acceptanceCriteriaMarks: _marks, ...writableBody } = bodyWithMarks
  const criteriaChange = {
    ...('acceptanceCriteria' in writableBody ? { acceptanceCriteria: writableBody.acceptanceCriteria } : {}),
    ...('acceptanceCriteriaMarks' in input ? { acceptanceCriteriaMarks: input.acceptanceCriteriaMarks } : {}),
  }
  if (
    (Object.keys(criteriaChange).length > 0 || plannedEffortMinutes !== undefined) &&
    detail.issue.revision !== expectedRevision
  ) {
    // Criterion IDs and an estimate written into the stored schedule both refer to the observed Work
    // Item, so a stale request is a revision conflict.
    throw new ProjectDataError(409, 'WorkItemRevisionConflict', 'Work Item revision does not match the expected revision.')
  }
  const acceptanceCriteria = readAcceptanceCriteriaChange(
    criteriaChange, detail.issue.acceptanceCriteria ?? [], options.agentFenced === true,
  )
  const effortChange = readWorkItemEffortChange(writableBody)
  const auditContext = createPublicMutationAuditContext(
    principal,
    mutationContext,
    options.auditRequest,
  )
  const now = new Date()
  const prepared = await options.extension?.prepare({
    principal,
    issue: detail.issue,
    resolvedConfiguration,
    auditContext,
    now,
  })
  const idempotencyTransaction = createPublicWorkItemIdempotencyTransaction(
    principal.directoryId,
    idempotency,
    prepared?.createReceipt,
  )
  let response: Awaited<ReturnType<typeof workItemDependencies.teamIssues.updateTeamIssue>>
  try {
    response = await workItemDependencies.teamIssues.updateTeamIssue(
      principal.directoryId,
      teamId,
      workItemId,
      {
        ...writableBody,
        ...(acceptanceCriteria === undefined ? {} : { acceptanceCriteria }),
        ...effortChange,
        textSource: 'credential',
        expectedRevision,
        authorizationSnapshot,
        ...(prepared && prepared.transactItems.length > 0
          ? { agentRunTransactItems: prepared.transactItems }
          : {}),
      },
      principal.userKey,
      auditContext,
      idempotencyTransaction,
    )
  } catch (error) {
    throw prepared ? await prepared.classifyFailure(error) : error
  }
  await prepared?.afterCommit?.()
  await projectWorkItemSearchDocumentBestEffort(
    principal.directoryId,
    response.issue,
    'Public Work Item update',
  )
  return { issue: response.issue, principal }
}

/**
 * Adapts request-bound canonical Work Item operations and authorization to the Public API port.
 *
 * @returns A Public API Work Item service backed by canonical application operations.
 */
export function createCanonicalPublicWorkItemService(): PublicWorkItemService {
  return {
    /** Reads bounded canonical discussion pages and rechecks access after the read. */
    async listComments(credential, teamId, workItemId, continuation, limit, assignedProjectId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read', teamId, evaluateProjectScopes: true,
      })
      const before = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
      if (assignedProjectId !== undefined && before.detail.issue.assignedProjectId !== assignedProjectId) {
        throw new PublicApiServiceError(403, 'forbidden', 'Work Item is outside the requested Project.')
      }
      const page = await workItemDependencies.collaboration.getThread({
        entityKey: createWorkItemCollaborationEntityKey(principal.directoryId, teamId, workItemId),
        viewerMemberKey: principal.userKey,
        includeReplies: true,
        newestFirst: true,
        includeScopeState: false,
        limit,
        cursor: continuation,
      })
      const current = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read', teamId, evaluateProjectScopes: true,
      })
      const after = await loadAuthorizedTeamIssue(current, teamId, workItemId, 'viewer')
      if (assignedProjectId !== undefined && after.detail.issue.assignedProjectId !== assignedProjectId) {
        throw new PublicApiServiceError(403, 'forbidden', 'Work Item is outside the requested Project.')
      }
      if (before.detail.issue.assignedProjectId !== after.detail.issue.assignedProjectId) {
        throw new PublicApiServiceError(409, 'conflict', 'Work Item assignment changed. Reload the discussion.')
      }
      return {
        items: page.comments.filter((comment) => !comment.deletedAt).map((comment) => ({
          id: comment.id,
          actorUserId: comment.authorMemberKey,
          body: comment.bodyMarkdown,
          createdAt: comment.createdAt,
        })),
        hasMore: page.nextCursor !== undefined,
        ...(page.nextCursor ? { nextContinuation: page.nextCursor } : {}),
      }
    },

    /** Revalidates comment write permissions for receipt replay. */
    async authorizeComment(credential, teamId, workItemId, assignedProjectId, assigneeUserId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.write', teamId, evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'member')
      if (assignedProjectId !== undefined && detail.issue.assignedProjectId !== assignedProjectId) {
        throw new PublicApiServiceError(403, 'forbidden', 'Work Item is outside the requested Project.')
      }
      if (assigneeUserId !== undefined && detail.issue.assigneeUserId !== assigneeUserId) {
        throw new PublicApiServiceError(403, 'forbidden', 'Work Item is assigned to another member.')
      }
    },

    /** Persists a progress note through the existing fenced collaboration transaction. */
    async addComment(credential, teamId, workItemId, body, mutationContext, assignedProjectId, assigneeUserId, agentRunFence) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.write', teamId, evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'member')
      if (assignedProjectId !== undefined && detail.issue.assignedProjectId !== assignedProjectId) {
        throw new PublicApiServiceError(403, 'forbidden', 'Work Item is outside the requested Project.')
      }
      if (assigneeUserId !== undefined && detail.issue.assigneeUserId !== assigneeUserId) {
        throw new PublicApiServiceError(403, 'forbidden', 'Work Item is assigned to another member.')
      }
      const entityKey = createWorkItemCollaborationEntityKey(principal.directoryId, teamId, workItemId)
      const authorizationConditionChecks = await createCollaborationCommentAuthorizationConditionChecks(
        principal, context, teamId, detail.issue.assignedProjectId,
      )
      const preparedFence = agentRunFence
        ? await prepareAgentRunCommentFence(principal, teamId, workItemId, agentRunFence, detail.issue.assigneeUserId, new Date())
        : undefined
      const comment = await workItemDependencies.collaboration.createComment({
        workspaceId: principal.directoryId,
        teamId,
        issueId: workItemId,
        workItemTitle: detail.issue.title,
        entityKey,
        projectId: detail.issue.assignedProjectId,
        projectEntityKey: detail.issue.assignedProjectId
          ? createProjectCollaborationEntityKey(principal.directoryId, detail.issue.assignedProjectId)
          : undefined,
        assigneeMemberKey: detail.issue.assigneeUserId,
        actorMemberKey: principal.userKey,
        bodyMarkdown: body,
        mentionMemberKeys: [],
        automaticWatcherCandidates: createTeamIssueAutomaticWatcherCandidates(detail.issue),
        deepLink: createTeamIssueDeepLink(teamId, workItemId),
        authorizationConditionChecks: [
          ...authorizationConditionChecks,
          ...(preparedFence?.conditionChecks ?? []),
        ],
        auditContext: createPublicMutationAuditContext(principal, mutationContext, {
          method: 'POST',
          path: `/api/v1/work-items/${encodeURIComponent(workItemId)}/comments`,
          query: { teamId, ...(assignedProjectId ? { assignedProjectId } : {}), ...(assigneeUserId ? { assigneeUserId } : {}) },
          body: { body },
        }),
      }).catch(async (error: unknown) => {
        throw preparedFence ? await preparedFence.classifyFailure(error) : error
      })
      await preparedFence?.afterCommit()
      await projectWorkspaceSearchDocumentBestEffort(() => createCommentSearchDocument(
        principal.directoryId, teamId, detail.issue, comment,
      ), 'Public Work Item comment creation')
      return {
        id: comment.id,
        actorUserId: comment.authorMemberKey,
        body: comment.bodyMarkdown,
        createdAt: comment.createdAt,
      }
    },
    async list(credential, filters, continuation, limit) {
      const teamId = typeof filters.teamId === 'string' ? filters.teamId : ''
      if (!teamId) {
        throw new PublicApiServiceError(400, 'invalid_request', 'teamId is required.')
      }
      const assignedProjectId = typeof filters.assignedProjectId === 'string'
        ? filters.assignedProjectId
        : undefined
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        ...(assignedProjectId ? { projectId: assignedProjectId } : {}),
        evaluateProjectScopes: true,
      })
      const permission = await requireTeamPermission(principal, teamId, 'viewer')
      const accessibleProjectIds = principal.isSystemAdmin
        ? undefined
        : (permission.projectAccesses ?? [])
            .filter((access) => projectAccessAllows(access, 'viewer'))
            .map((access) => access.projectId)
      if (
        assignedProjectId &&
        accessibleProjectIds &&
        !accessibleProjectIds.includes(assignedProjectId)
      ) {
        return { items: [], hasMore: false }
      }
      const page = await workItemDependencies.teamIssues.getPublicWorkItemPage(
        principal.directoryId,
        teamId,
        {
          limit,
          ...(continuation ? { cursor: continuation } : {}),
          ...(assignedProjectId ? { assignedProjectId } : {}),
          ...(typeof filters.assigneeUserId === 'string'
            ? { assigneeUserId: filters.assigneeUserId }
            : {}),
          ...(typeof filters.workflowStatusId === 'string'
            ? { workflowStatusId: filters.workflowStatusId }
            : {}),
          ...(typeof filters.workItemTypeId === 'string'
            ? { workItemTypeId: filters.workItemTypeId }
            : {}),
          ...(typeof filters.updatedAfter === 'string'
            ? { updatedAfter: filters.updatedAfter }
            : {}),
          ...(accessibleProjectIds ? { accessibleProjectIds } : {}),
        },
      )
      // A title keyword narrows each stored page after current RBAC, so a page can be empty while
      // hasMore stays true, as with the other filters.
      const matchesTitle = typeof filters.query === 'string'
        ? createWorkItemTitleMatcher(filters.query)
        : undefined
      return {
        items: page.issues
          .filter((issue) => matchesTitle === undefined || matchesTitle(issue.title))
          .map(projectPublicWorkItem),
        hasMore: page.nextCursor !== undefined,
        ...(page.nextCursor ? { nextContinuation: page.nextCursor } : {}),
      }
    },

    async get(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      return projectPublicWorkItem((await loadAuthorizedTeamIssue(
        principal,
        teamId,
        workItemId,
        'viewer',
      )).detail.issue)
    },

    /**
     * Reads the acceptance criteria of a Work Item the credential can view.
     *
     * @param credential - Authenticated developer credential used for current RBAC checks.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns The schema version, Team ID, Work Item ID, the Work Item revision the list was read at,
     * and the criteria in order (empty when none).
     */
    async getAcceptanceCriteria(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const { issue } = (await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')).detail
      return {
        schemaVersion: 1,
        teamId: issue.teamId,
        workItemId: issue.id,
        revision: issue.revision,
        items: (issue.acceptanceCriteria ?? []).map((criterion) => ({ ...criterion })),
      }
    },

    /**
     * Reads the estimate, remaining effort, and recorded progress of a Work Item the credential can view.
     *
     * @param credential - Authenticated developer credential used for current RBAC checks.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns The schema version, Team ID, Work Item ID, the Work Item revision the values were read at,
     * and each value that is set.
     */
    async getEffort(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const { issue } = (await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')).detail
      return {
        schemaVersion: 1,
        teamId: issue.teamId,
        workItemId: issue.id,
        revision: issue.revision,
        ...(issue.schedule.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: issue.schedule.plannedEffortMinutes }),
        ...(issue.remainingEffortMinutes === undefined ? {} : { remainingEffortMinutes: issue.remainingEffortMinutes }),
        ...(issue.progressPercent === undefined ? {} : { progressPercent: issue.progressPercent }),
      }
    },

    /**
     * Reads the actual start and end dates of a Work Item the credential can view.
     *
     * @param credential - Authenticated developer credential used for current RBAC checks.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns The schema version, Team ID, Work Item ID, the Work Item revision the dates were read
     * at, and each date that is recorded.
     */
    async getActualDates(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const { issue } = (await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')).detail
      return {
        schemaVersion: 1,
        teamId: issue.teamId,
        workItemId: issue.id,
        revision: issue.revision,
        ...(issue.actualStartDate === undefined ? {} : { actualStartDate: issue.actualStartDate }),
        ...(issue.actualEndDate === undefined ? {} : { actualEndDate: issue.actualEndDate }),
      }
    },

    /**
     * Reads the key of a Work Item the credential can view.
     *
     * @param credential - Authenticated developer credential used for current RBAC checks.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns The Team ID, Work Item ID, creation time, and key, which is absent on Work Items created
     * before keys.
     */
    async getKey(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const { issue } = (await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')).detail
      return {
        schemaVersion: 1,
        teamId: issue.teamId,
        workItemId: issue.id,
        createdAt: issue.createdAt,
        ...(issue.key === undefined ? {} : { key: issue.key }),
      }
    },

    /**
     * Reads the parent, children, and WBS number of a Work Item the credential can view.
     *
     * @param credential - Authenticated developer credential used for current RBAC checks.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns The readable parent and children and the WBS number; an archived Work Item is
     * outside the tree and has no parent, children, or number.
     */
    async getHierarchy(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
      /**
       * Tells whether the credential may read a Work Item in this Team.
       *
       * @param issue - Work Item to check.
       * @returns Whether the Work Item is readable.
       */
      const isReadable = (issue: TeamIssueResponseItem) =>
        filterAccessibleTeamIssues([issue], principal, context).length > 0
      let hierarchy
      try {
        hierarchy = await readTeamWorkItemHierarchy(principal.directoryId, context.team.id, isReadable)
      } catch (error) {
        if (!(error instanceof ProjectDataError && error.code === 'WorkItemListLimitExceeded')) throw error
        // A Team too large for the tree still answers for one Work Item, without a WBS number.
        return {
          schemaVersion: 1,
          teamId: detail.issue.teamId,
          workItemId: detail.issue.id,
          ...await readWorkItemHierarchyLinks(principal.directoryId, context.team.id, detail.issue, isReadable),
        }
      }
      const node = hierarchy.nodes.find((candidate) => candidate.workItemId === detail.issue.id)
      return {
        schemaVersion: 1,
        teamId: detail.issue.teamId,
        workItemId: detail.issue.id,
        parentWorkItemId: node?.parentWorkItemId ?? null,
        childWorkItemIds: node?.childWorkItemIds ?? [],
        ...(node ? { wbsNumber: node.wbsNumber } : {}),
      }
    },

    /**
     * Evaluates the Team's completion Gate against a Work Item the credential can view.
     *
     * @param credential - Authenticated developer credential used for current RBAC checks.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns Every condition the Team evaluates with its state at the Work Item's revision.
     */
    async getCompletionGate(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const { issue } = (await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')).detail
      const { configuration } = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        issue.teamId,
      )
      return {
        schemaVersion: 1,
        teamId: issue.teamId,
        workItemId: issue.id,
        revision: issue.revision,
        ...await readWorkItemCompletionGateStatus(
          principal.directoryId,
          issue.teamId,
          issue,
          configuration,
          workItemDependencies,
        ),
      }
    },

    async listWorkItemTypes(credential, teamId, assignedProjectId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      const permission = await requireTeamPermission(principal, teamId, 'viewer')
      requireAssignedProjectPermission(principal, permission, assignedProjectId, 'viewer')
      const resolvedConfiguration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        teamId,
      )
      const accessibleProjectIds = assignedProjectId !== undefined ? new Set([assignedProjectId]) : principal.isSystemAdmin
        ? undefined
        : new Set(
            (permission.projectAccesses ?? [])
              .filter((access) => projectAccessAllows(access, 'viewer'))
              .map((access) => access.projectId),
          )
      return createPublicWorkItemTypeCatalog(
        teamId,
        resolvedConfiguration,
        accessibleProjectIds,
      )
    },

    async listWorkItemTemplates(credential, teamId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      await requireTeamPermission(principal, teamId, 'viewer')
      return { teamId, templates: await listPublicWorkItemTemplates(principal, teamId) }
    },

    /**
     * Revalidates public access and calculates a non-mutating Work Item Type preview.
     *
     * @param credential - Authenticated developer credential.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item whose type would change.
     * @param input - Target type, optional Project proposal, and expected revision.
     * @returns Server-calculated field and workflow impact.
     */
    async previewTypeChange(credential, teamId, workItemId, input) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.write',
        teamId,
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      const permission = await requireTeamPermission(principal, teamId, 'member')
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        workItemId,
        { consistentIssueRead: true, includeEvents: false },
      )
      if (detail.issue.revision !== input.expectedRevision) {
        throw new ProjectDataError(
          409,
          'WorkItemRevisionConflict',
          'Work Item changed. Reload and try again.',
        )
      }
      requireAssignedProjectPermission(
        principal,
        permission,
        detail.issue.assignedProjectId,
        'member',
      )
      const proposedAssignedProjectId = 'assignedProjectId' in input
        ? readAssignedProjectId(input.assignedProjectId)
        : detail.issue.assignedProjectId
      if ('assignedProjectId' in input) {
        requireAssignedProjectPermission(
          principal,
          permission,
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
        input.targetWorkItemTypeId,
        proposedAssignedProjectId ?? undefined,
        input.expectedRevision,
      )
      const approvalCompletionTransitionConflict = await hasWorkItemApprovalCompletionTransitionConflict(
        principal.directoryId,
        teamId,
        workItemId,
        preview.targetWorkItemTypeId,
        preview.invalidWorkflowStatusId === undefined
          ? preview.currentWorkflowStatusId
          : preview.targetInitialWorkflowStatusId,
        resolvedConfiguration.configuration,
      )
      const accessibleProjectIds = principal.isSystemAdmin
        ? undefined
        : new Set(
            (permission.projectAccesses ?? [])
              .filter((access) => projectAccessAllows(access, 'viewer'))
              .map((access) => access.projectId),
          )
      return projectPublicWorkItemTypeChangePreview({
        ...preview,
        approvalCompletionTransitionConflict,
        requiresResolution: preview.requiresResolution || approvalCompletionTransitionConflict,
      }, accessibleProjectIds)
    },

    async authorizeCreate(credential, input, storedBody, requestId) {
      // A replay returns the stored Work Item, so it checks the request as sent: a template that was
      // disabled or changed since the first create does not change the answer.
      const { teamId, ...requestInput } = input
      const workItemInput = withoutPublicWorkItemTemplate(requestInput)
      rejectInternalPublicCreateWorkItemFields(workItemInput)
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.write',
        teamId,
        ...(typeof requestInput.assignedProjectId === 'string'
          ? { projectId: requestInput.assignedProjectId }
          : {}),
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      const permission = await requireTeamPermission(principal, teamId, 'member')
      const body = normalizeTeamIssueInput(workItemInput, permission.team)
      requireAssignedProjectPermission(
        principal,
        permission,
        readAssignedProjectId(body.assignedProjectId),
        'member',
      )
      // A receipt replay never reaches the storage adapter, so it restores a projection the first
      // create may have missed from the Work Item as stored now.
      if (isRecord(storedBody) && typeof storedBody.id === 'string' && storedBody.teamId === teamId) {
        await repairReplayedWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          storedBody.id,
          'Public Work Item creation replay',
          requestId,
        )
      }
    },

    async create(credential, input, context) {
      const { teamId, ...requestInput } = input
      // The request as sent, not the template it names, identifies a retry.
      const createIdentity = createPublicApiWorkItemCreateIdentity(
        credential.workspaceId,
        readCredentialPrincipalKey(credential),
        context,
        teamId,
        requestInput,
      )
      const authorization = await resolveStableWorkItemAuthorization(
        credential.workspaceId,
        // A template never sets the Project, so the credential is checked before the template is read.
        async () => await resolveDeveloperCredentialPrincipal(credential, {
          permission: 'work-items.write',
          teamId,
          ...(typeof requestInput.assignedProjectId === 'string'
            ? { projectId: requestInput.assignedProjectId }
            : {}),
          evaluateProjectScopes: true,
        }),
        async (principal) => {
          requireWorkspaceBusinessWrite(principal)
          const permission = await requireTeamPermission(principal, teamId, 'member')
          const templatedInput = await applyPublicWorkItemTemplateForCreate(
            principal.directoryId,
            teamId,
            requestInput,
            createIdentity.issueId,
          )
          rejectInternalPublicCreateWorkItemFields(templatedInput)
          const body = normalizeTeamIssueInput(templatedInput, permission.team)
          requireAssignedProjectPermission(
            principal,
            permission,
            readAssignedProjectId(body.assignedProjectId),
            'member',
          )
          return templatedInput
        },
      )
      const workItemInput = authorization.value
      return projectPublicWorkItem(await createCanonicalPublicWorkItem(
        authorization.principal,
        teamId,
        workItemInput,
        context,
        '/api/v1/work-items',
        createIdentity,
        authorization.authorizationSnapshot,
      ))
    },

    async authorizeUpdate(credential, teamId, workItemId, input) {
      rejectInternalWorkItemUpdateFields(input)
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.write',
        teamId,
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      const permission = await requireTeamPermission(principal, teamId, 'member')
      const body = normalizeTeamIssueInput(input, permission.team)
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        workItemId,
        { consistentIssueRead: true, includeEvents: false },
      )
      requireAssignedProjectPermission(
        principal,
        permission,
        detail.issue.assignedProjectId,
        'member',
      )
      requireAssignedProjectPermission(
        principal,
        permission,
        readAssignedProjectId(body.assignedProjectId),
        'member',
      )
    },

    async update(
      credential,
      teamId,
      workItemId,
      input,
      mutationContext,
      idempotency,
      agentRunFence,
    ) {
      const { issue } = await updateCanonicalPublicWorkItem(
        credential,
        teamId,
        workItemId,
        input,
        mutationContext,
        idempotency,
        {
          auditRequest: {
            method: 'PATCH',
            path: `/api/v1/work-items/${encodeURIComponent(workItemId)}`,
            query: { teamId },
            body: input,
          },
          ...(agentRunFence
            ? { extension: createAgentRunMutationFenceExtension(teamId, workItemId, agentRunFence), agentFenced: true }
            : {}),
        },
      )
      return projectPublicWorkItem(issue)
    },

    async authorizeDelete(credential, teamId, workItemId) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.write',
        teamId,
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      await requireTeamPermission(principal, teamId, 'member')
      const enterpriseEvaluation = principal.enterpriseAuthorizationEvaluation
      if (
        enterpriseEvaluation &&
        !evaluateEnterpriseAccess({
          permission: 'work-items.write',
          principal: enterpriseEvaluation.principal,
          assignments: enterpriseEvaluation.assignments,
          customRoles: enterpriseEvaluation.snapshot.customRoles,
          groupMappings: enterpriseEvaluation.groupMappings,
          resource: {
            workspaceId: principal.directoryId,
            kind: 'team',
            targetId: teamId,
          },
        }).allowed
      ) {
        throw new ProjectDataError(
          403,
          'ProjectAccessDenied',
          `User "${principal.userKey}" cannot prove current Team write access for deleted Work Item "${workItemId}".`,
        )
      }
    },

    async delete(
      credential,
      teamId,
      workItemId,
      expectedRevision,
      mutationContext,
      idempotency,
    ) {
      const authorization = await resolveStableWorkItemAuthorization(
        credential.workspaceId,
        async () => await resolveDeveloperCredentialPrincipal(credential, {
          permission: 'work-items.write',
          teamId,
          evaluateProjectScopes: true,
        }),
        async (principal) => {
          requireWorkspaceBusinessWrite(principal)
          await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'member')
          return await createDependencyFencedWorkItemAuthorizationSnapshot(
            principal,
            teamId,
            workItemId,
          )
        },
      )
      const { principal, authorizationSnapshot } = authorization
      if (
        authorization.value.planningRevision !==
          authorizationSnapshot.planningRevision
      ) {
        throw createWorkItemAuthorizationChangedError()
      }
      const externalLinks = await developerPlatformDependencies.externalLinks.listExternalWorkItemLinks({
        workspaceId: principal.directoryId,
        teamId,
        workItemId,
      })
      if (externalLinks.length > 0) {
        throw new PublicApiServiceError(
          409,
          'conflict',
          'Unlink all external resources before deleting this Work Item.',
        )
      }
      if (!workItemDependencies.teamIssues.deleteTeamIssue) {
        throw new PublicApiServiceError(
          503,
          'temporarily_unavailable',
          'Canonical Work Item deletion is not configured.',
          true,
        )
      }
      const deletionAuditContext = createPublicMutationAuditContext(principal, mutationContext, {
        method: 'DELETE',
        path: `/api/v1/work-items/${encodeURIComponent(workItemId)}`,
        query: { teamId },
        body: { expectedRevision },
      })
      const [externalLinkFence, documentBacklinkFence, relationCleanup, collectionCleanup] = await Promise.all([
        developerPlatformDependencies.transactions.prepareWorkItemDeletionFenceTransactWrite?.({
          workspaceId: principal.directoryId,
          teamId,
          workItemId,
        }),
        workItemDependencies.documents.prepareWorkItemDeletionFenceTransactWrite({
          workspaceId: principal.directoryId,
          workItemId: `team/${teamId}/issue/${workItemId}`,
        }),
        workItemDependencies.workItemConfigurations.prepareWorkItemDeletionRelationCleanup?.(
          principal.directoryId,
          teamId,
          workItemId,
          {
            context: deletionAuditContext,
            actorMemberKey: principal.userKey,
            createDeepLink: (endpointId) => createTeamIssueDeepLink(teamId, endpointId),
            // The delete event takes slot 0 and a released Agent Run the next one.
            firstSequence: AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM + 1,
          },
        ),
        workItemDependencies.collections.prepareWorkItemReferenceCleanup?.(
          principal.directoryId,
          teamId,
          workItemId,
        ),
      ])
      if (relationCleanup && relationCleanup.childWorkItemIds.length > 0) {
        // Deleting a parent would leave its children under a Work Item that no longer exists.
        throw new PublicApiServiceError(
          409,
          'conflict',
          'Delete the child Work Items or move them to another parent before deleting this Work Item.',
        )
      }
      const referenceCleanupFences = [
        ...(relationCleanup?.transactItems ?? []).map((transactWriteItem) => ({
          kind: 'relations' as const,
          transactWriteItem,
        })),
        ...(collectionCleanup ?? []).map((transactWriteItem) => ({
          kind: 'collections' as const,
          transactWriteItem,
        })),
      ]
      if (referenceCleanupFences.length > WORK_ITEM_DELETION_REFERENCE_CLEANUP_LIMIT) {
        throw new PublicApiServiceError(
          409,
          'conflict',
          'This Work Item has too many relations and Collection references to delete in one step. Remove some of them first.',
        )
      }
      const agentRunFences = await createAgentRunDeletionFences(
        principal,
        teamId,
        workItemId,
        deletionAuditContext,
        new Date(),
      )
      const response = await workItemDependencies.teamIssues.deleteTeamIssue(
        principal.directoryId,
        teamId,
        workItemId,
        expectedRevision,
        principal.userKey,
        deletionAuditContext,
        createPublicWorkItemIdempotencyTransaction(
          principal.directoryId,
          idempotency,
        ),
        [
          ...(externalLinkFence
            ? [{
                kind: 'external-links' as const,
                transactWriteItem: externalLinkFence.transactWriteItem,
              }]
            : []),
          {
            kind: 'document-backlinks',
            transactWriteItem: documentBacklinkFence.transactWriteItem,
          },
          ...agentRunFences,
          ...referenceCleanupFences,
        ],
        undefined,
        authorizationSnapshot,
      )
      await deleteWorkspaceSearchDocumentBestEffort(
        principal.directoryId,
        'work-item',
        createTeamIssueAuditEntityId(teamId, workItemId),
        'Public Work Item deletion',
      )
      return projectPublicWorkItem(response.issue)
    },

    async authorizeExternalLink(credential, teamId, workItemId, write) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: write ? 'work-items.write' : 'work-items.read',
        teamId,
        evaluateProjectScopes: true,
      })
      if (write) requireWorkspaceBusinessWrite(principal)
      await loadAuthorizedTeamIssue(
        principal,
        teamId,
        workItemId,
        write ? 'member' : 'viewer',
      )
    },

    async authorizeWebhookTeams(managementPrincipal, teamIds) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: 'workspace.manage',
      })
      requireWorkspaceBusinessWrite(principal)
      for (const teamId of teamIds) {
        await requireWebhookTeamPermission(principal, teamId)
      }
    },

    async dryRunImport(managementPrincipal, input) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: 'work-items.write',
        teamId: input.teamId,
        ...(input.assignedProjectId ? { projectId: input.assignedProjectId } : {}),
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      await requirePublicImportPermission(principal, input)
      return (await validatePublicImport(principal, input, undefined, { checkTeamLinkCapacity: true })).report
    },

    async commitImport(managementPrincipal, dryRunJobId, input, mutationContext) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: 'work-items.write',
        teamId: input.teamId,
        ...(input.assignedProjectId ? { projectId: input.assignedProjectId } : {}),
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      if (dryRunJobId) {
        const dryRunJob = (await developerPlatformDependencies.imports.listImportJobs(principal.directoryId))
          .find((job) => job.id === dryRunJobId)
        if (
          !dryRunJob ||
          dryRunJob.createdByUserId !== principal.userKey ||
          !dryRunJob.dryRun
        ) {
          throw new PublicApiServiceError(404, 'not_found', 'Import dry-run job was not found.')
        }
        if (dryRunJob.status !== 'completed' || (dryRunJob.report?.invalidRows ?? 1) > 0) {
          throw new PublicApiServiceError(
            409,
            'conflict',
            'Import dry-run must complete without invalid rows before commit.',
          )
        }
        if (!matchesImportJobInput(dryRunJob, input)) {
          throw new PublicApiServiceError(
            409,
            'conflict',
            'Import metadata differs from the dry-run. Run validation again.',
          )
        }
      }
      await requirePublicImportPermission(principal, input)
      // Read before the job exists, so a failed read leaves nothing to fail and the client can retry.
      const defaultCalendarPolicy = await readWorkspaceWorkItemCalendarPolicy(
        principal.directoryId,
        { teamId: input.teamId },
      )
      const jobId = createWorkItemImportJobId(
        principal.directoryId,
        principal.userKey,
        mutationContext.idempotencyKey,
      )
      const job = await developerPlatformDependencies.imports.createImportJob({
        workspaceId: principal.directoryId,
        createdByUserId: principal.userKey,
        jobId,
        input: {
          format: input.format,
          teamId: input.teamId,
          ...(input.assignedProjectId
            ? { assignedProjectId: input.assignedProjectId }
            : {}),
          mapping: input.mapping,
          dryRun: false,
        },
      })
      if (job.status === 'completed') return job
      if (job.status === 'failed' || job.status === 'cancelled') {
        throw new PublicApiServiceError(
          409,
          'conflict',
          'The deterministic import job is already in a terminal state.',
        )
      }
      try {
        await stageWorkItemImport({
          jobId: job.id,
          workspaceId: principal.directoryId,
          createdByUserId: principal.userKey,
          teamId: input.teamId,
          ...(input.assignedProjectId
            ? { assignedProjectId: input.assignedProjectId }
            : {}),
          format: input.format,
          sourceContent: input.source.content,
          mapping: input.mapping,
          defaultCalendarPolicy,
          requestFingerprint: createHash('sha256')
            .update(`management-import-v1\n${mutationContext.idempotencyKey}`)
            .digest('hex'),
        }, {
          executions: developerPlatformDependencies.workItemImportExecutions,
          sources: developerPlatformDependencies.workItemImportSources,
          queue: developerPlatformDependencies.workItemImportQueue,
          now: () => new Date(),
        })
        return job
      } catch (error) {
        if (!(error instanceof WorkItemImportError && error.retryable)) {
          await failImportJobBestEffort(principal.directoryId, job.id, error)
        }
        throw error
      }
    },

    async authorizeImportJob(managementPrincipal, job, write) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: write ? 'work-items.write' : 'work-items.read',
        teamId: job.teamId,
        ...(job.assignedProjectId ? { projectId: job.assignedProjectId } : {}),
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      if (job.createdByUserId !== principal.userKey) {
        throw new PublicApiServiceError(404, 'not_found', 'Import job was not found.')
      }
      const permission = await requireTeamPermission(
        principal,
        job.teamId,
        write ? 'member' : 'viewer',
      )
      requireAssignedProjectPermission(
        principal,
        permission,
        job.assignedProjectId,
        write ? 'member' : 'viewer',
      )
    },

    async getImportProgress(managementPrincipal, job) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: 'work-items.read',
        teamId: job.teamId,
        ...(job.assignedProjectId ? { projectId: job.assignedProjectId } : {}),
        evaluateProjectScopes: true,
      })
      const execution = job.dryRun
        ? undefined
        : await developerPlatformDependencies.workItemImportExecutions.get(principal.directoryId, job.id)
      return createImportJobProgress(job, execution)
    },

    async cancelImport(managementPrincipal, job) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: 'work-items.write',
        teamId: job.teamId,
        ...(job.assignedProjectId ? { projectId: job.assignedProjectId } : {}),
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      if (job.createdByUserId !== principal.userKey) {
        throw new PublicApiServiceError(404, 'not_found', 'Import job was not found.')
      }
      const permission = await requireTeamPermission(principal, job.teamId, 'member')
      requireAssignedProjectPermission(
        principal,
        permission,
        job.assignedProjectId,
        'member',
      )
      if (job.status === 'cancelled') return job
      if (job.status === 'completed' || job.status === 'failed') {
        throw new PublicApiServiceError(
          409,
          'conflict',
          'Only a queued or running import can be cancelled.',
        )
      }
      await requestWorkItemImportCancellation(
        principal.directoryId,
        job.id,
        {
          executions: developerPlatformDependencies.workItemImportExecutions,
          sources: developerPlatformDependencies.workItemImportSources,
          jobs: createWorkItemImportJobLifecycle(),
          now: () => new Date(),
        },
      )
      return requireImportJob(principal.directoryId, job.id)
    },

    async export(managementPrincipal, _format, continuation, limit, includeStructure = false, filters = {}) {
      const principal = await resolveDeveloperManagementPrincipal(managementPrincipal, {
        permission: 'work-items.read',
        evaluateProjectScopes: true,
      })
      requireWorkspaceBusinessWrite(principal)
      return readAccessibleWorkItemExportPage(
        principal,
        continuation,
        limit,
        includeStructure,
        filters,
      )
    },
  }
}

/** Production connector runtime の API/worker 共有 components です。 */
type ConnectorRuntimeBundle = {
  /** OAuth lifecycle と conflict recovery の API boundary です。 */
  authorization: ConnectorAuthorizationRuntime
  /** Provider と canonical Work Item の双方向 sync engine です。 */
  syncEngine: ConnectorSyncEngine
  /** Providers whose adapter this runtime registered, used by the connector catalog. */
  providers: readonly ConnectorProviderId[]
}

/** Canonical Work Item service を connector worker の current-RBAC/CAS boundary へ適合します。 */
export function createCanonicalConnectorWorkItemGateway(): ConnectorWorkItemGateway {
  return {
    async authorize(workspaceId, actorUserId, teamId, workItemId, write) {
      try {
        const principal = await resolveConnectorActorPrincipal(
          workspaceId,
          actorUserId,
          {
            permission: write ? 'work-items.write' : 'work-items.read',
            teamId,
            evaluateProjectScopes: true,
          },
        )
        if (write) requireWorkspaceBusinessWrite(principal)
        await loadAuthorizedTeamIssue(
          principal,
          teamId,
          workItemId,
          write ? 'member' : 'viewer',
        )
      } catch (error) {
        if (
          (
            error instanceof PublicApiServiceError ||
            error instanceof ProjectDataError ||
            error instanceof WorkspaceAccessError
          ) &&
          (error.status === 403 || error.status === 404)
        ) {
          throw new ConnectorRuntimeError(
            'ConnectorWorkItemAccessDenied',
            'The connector actor cannot access this Work Item.',
          )
        }
        throw error
      }
    },

    async get(workspaceId, teamId, workItemId) {
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        workspaceId,
        teamId,
        workItemId,
        { consistentIssueRead: true, includeEvents: false },
      )
      return toConnectorWorkItemSnapshot(detail.issue)
    },

    async applyExternal(input) {
      const preauthorizedPrincipal = await resolveConnectorActorPrincipal(
        input.workspaceId,
        input.actorUserId,
        {
          permission: 'work-items.write',
          teamId: input.teamId,
          evaluateProjectScopes: true,
        },
      )
      requireWorkspaceBusinessWrite(preauthorizedPrincipal)
      await requireTeamPermission(preauthorizedPrincipal, input.teamId, 'member')
      const requestFingerprint = createHash('sha256')
        .update(stableDigestStringify({
          version: 1,
          workspaceId: input.workspaceId,
          teamId: input.teamId,
          workItemId: input.workItemId,
          actorUserId: input.actorUserId,
          expectedRevision: input.expectedRevision,
          patch: input.patch,
        }))
        .digest('hex')
      const credentialId = `connector-sync:${createHash('sha256')
        .update(`${input.workspaceId}\0${input.actorUserId}`)
        .digest('hex')
        .slice(0, 48)}`
      const reservationRequest = {
        workspaceId: input.workspaceId,
        credentialId,
        idempotencyKey: input.operationId,
        requestFingerprint,
      }
      const reservation = await developerPlatformDependencies.idempotency.reserveIdempotency(
        reservationRequest,
      )
      if (reservation.status === 'replay') {
        const replayPrincipal = await resolveConnectorActorPrincipal(
          input.workspaceId,
          input.actorUserId,
          {
            permission: 'work-items.write',
            teamId: input.teamId,
            evaluateProjectScopes: true,
          },
        )
        requireWorkspaceBusinessWrite(replayPrincipal)
        await loadAuthorizedTeamIssue(
          replayPrincipal,
          input.teamId,
          input.workItemId,
          'member',
        )
        return {
          kind: 'applied',
          workItem: readConnectorWorkItemReplay(
            reservation.response,
            input.teamId,
            input.workItemId,
          ),
        }
      }
      if (reservation.status === 'in-progress') {
        throw new ConnectorRuntimeError(
          'ConnectorWorkItemMutationInProgress',
          'The same connector Work Item mutation is still in progress.',
          { retryable: true },
        )
      }
      const completionRequest = {
        ...reservationRequest,
        reservationId: reservation.reservationId,
      }
      try {
        const authorization = await resolveStableWorkItemAuthorization(
          input.workspaceId,
          async () => await resolveConnectorActorPrincipal(
            input.workspaceId,
            input.actorUserId,
            {
              permission: 'work-items.write',
              teamId: input.teamId,
              evaluateProjectScopes: true,
            },
          ),
          async (principal) => {
            requireWorkspaceBusinessWrite(principal)
            const permission = await requireTeamPermission(
              principal,
              input.teamId,
              'member',
            )
            const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
              input.workspaceId,
              input.teamId,
              input.workItemId,
              { consistentIssueRead: true, includeEvents: false },
            )
            requireAssignedProjectPermission(
              principal,
              permission,
              detail.issue.assignedProjectId,
              'member',
            )
            const schedule = input.patch.schedule === undefined
              ? undefined
              : await readConnectorScheduleChange(
                  principal,
                  input.teamId,
                  input.workItemId,
                  detail.issue.schedule,
                  input.patch.schedule,
                )
            return { detail, permission, schedule }
          },
        )
        const { principal, authorizationSnapshot } = authorization
        const { detail, permission, schedule } = authorization.value
        if (detail.issue.revision !== input.expectedRevision) {
          await developerPlatformDependencies.idempotency.releaseIdempotency(completionRequest)
          return {
            kind: 'conflict',
            workItem: toConnectorWorkItemSnapshot(detail.issue),
          }
        }
        if (schedule?.kind === 'rejected') {
          await developerPlatformDependencies.idempotency.releaseIdempotency(completionRequest)
          return {
            kind: 'rejected',
            workItem: toConnectorWorkItemSnapshot(detail.issue),
            reason: schedule.reason,
          }
        }
        if (
          schedule?.dependencyAuthorizationSnapshot &&
          schedule.dependencyAuthorizationSnapshot.planningRevision !==
            authorizationSnapshot.planningRevision
        ) {
          throw createWorkItemAuthorizationChangedError()
        }
        const configuration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
          input.workspaceId,
          input.teamId,
        )
        // A two-state resource (a GitHub issue) carries open / closed, which becomes a status of the
        // matching category in the Work Item's own workflow.
        const stateStatus = input.patch.state === undefined || input.patch.status !== undefined
          ? undefined
          : resolveConnectorStateStatus(
              resolveWorkItemTypeWorkflow(configuration.configuration, detail.issue.workItemTypeId, { allowArchived: true }),
              detail.issue.workflowStatusId,
              input.patch.state,
            )
        if (stateStatus?.kind === 'unavailable') {
          // The workflow cannot follow the resource from here; the link records a conflict and the
          // other linked resources keep synchronizing.
          await developerPlatformDependencies.idempotency.releaseIdempotency(completionRequest)
          return {
            kind: 'rejected',
            workItem: toConnectorWorkItemSnapshot(detail.issue),
            reason: 'state-status-unavailable',
          }
        }
        const workflowStatusId = input.patch.status ??
          (stateStatus?.kind === 'status' ? stateStatus.statusId : undefined)
        const body = normalizeTeamIssueInput({
          expectedRevision: input.expectedRevision,
          ...(input.patch.title !== undefined ? { title: input.patch.title } : {}),
          ...(input.patch.description !== undefined
            ? { description: input.patch.description }
            : {}),
          ...(workflowStatusId !== undefined ? { workflowStatusId } : {}),
          ...(schedule ? { schedule: schedule.schedule } : {}),
        }, permission.team)
        let configuredBody: Awaited<ReturnType<typeof prepareConfiguredUpdateWorkItem>>
        try {
          configuredBody = await prepareConfiguredUpdateWorkItem(
            input.workspaceId,
            input.teamId,
            detail.issue,
            body,
            configuration,
            CREDENTIAL_WORKFLOW_RULE_PRINCIPAL,
          )
        } catch (error) {
          // A transition rule, completion gate, or configuration validation (such as a required
          // custom field that quick capture left empty) refuses the change for good; retrying the
          // poll cannot succeed, so the link records a conflict and polling moves on. Storage and
          // contention failures still propagate so the poll retries.
          if (!isPermanentConnectorUpdateRefusal(error)) throw error
          await developerPlatformDependencies.idempotency.releaseIdempotency(completionRequest)
          return {
            kind: 'rejected',
            workItem: toConnectorWorkItemSnapshot(detail.issue),
            reason: 'workflow-rule-rejected',
          }
        }
        const idempotencyTransaction: WorkItemIdempotencyTransaction | undefined =
          developerPlatformDependencies.transactions.prepareIdempotencyCompletionTransactWrite
            ? {
                async prepare(response) {
                  return developerPlatformDependencies.transactions.prepareIdempotencyCompletionTransactWrite?.({
                    ...completionRequest,
                    response,
                  })
                },
              }
            : undefined
        const response = await workItemDependencies.teamIssues.updateTeamIssue(
          input.workspaceId,
          input.teamId,
          input.workItemId,
          // The linked resource is written outside the Workspace, so new text needs a check (ADR 0148).
          { ...configuredBody, authorizationSnapshot, textSource: 'connector' },
          principal.userKey,
          createMutationAuditContext({
            workspaceId: input.workspaceId,
            actor: {
              id: principal.actorId,
              kind: 'user',
              displayName: principal.userKey,
            },
            idempotencyKey: input.operationId,
            request: {
              method: 'SYNC',
              path: `/connector-sync/work-items/${input.workItemId}`,
              body: input.patch,
            },
            source: {
              kind: 'system',
              requestId: `connector-sync-${createHash('sha256')
                .update(input.operationId)
                .digest('hex')
                .slice(0, 24)}`,
            },
          }),
          idempotencyTransaction,
        )
        await developerPlatformDependencies.idempotency.completeIdempotency({
          ...completionRequest,
          response: { status: 200, body: response.issue },
        })
        await projectWorkItemSearchDocumentBestEffort(
          input.workspaceId,
          response.issue,
          'Connector Work Item synchronization',
        )
        return {
          kind: 'applied',
          workItem: toConnectorWorkItemSnapshot(response.issue),
        }
      } catch (error) {
        await developerPlatformDependencies.idempotency
          .releaseIdempotency(completionRequest)
          .catch(() => undefined)
        if (error instanceof ProjectDataError && error.code === 'WorkItemRevisionConflict') {
          const latest = await workItemDependencies.teamIssues.getTeamIssueDetail(
            input.workspaceId,
            input.teamId,
            input.workItemId,
            { consistentIssueRead: true, includeEvents: false },
          )
          return {
            kind: 'conflict',
            workItem: toConnectorWorkItemSnapshot(latest.issue),
          }
        }
        if (error instanceof ProjectDataError && error.code === 'WorkItemAuthorizationChanged') {
          throw new ConnectorRuntimeError(
            'ConnectorWorkItemAuthorizationChanged',
            'Work Item authorization changed during connector synchronization.',
            { retryable: true },
          )
        }
        throw error
      }
    },
  }
}

/** Connector actor の current Workspace membership を解決します。 */
function resolveConnectorActorPrincipal(
  workspaceId: string,
  actorUserId: string,
  requirement: DeveloperAuthorizationRequirement,
) {
  return resolveDeveloperCredentialPrincipal({
    kind: 'oauth-token',
    workspaceId,
    credentialId: `connector-actor:${createHash('sha256')
      .update(actorUserId)
      .digest('hex')
      .slice(0, 48)}`,
    subjectUserId: actorUserId,
    scopes: [],
  }, requirement)
}

/** Canonical response を provider-neutral connector snapshot へ変換します。 */
function toConnectorWorkItemSnapshot(
  issue: TeamIssueResponseItem,
): ConnectorWorkItemSnapshot {
  return {
    id: issue.id,
    teamId: issue.teamId,
    revision: issue.revision,
    title: issue.title,
    ...(issue.description ? { description: issue.description } : {}),
    status: issue.workflowStatusId,
    statusCategory: issue.statusCategory,
    ...toConnectorEventScheduleField(issue.schedule),
    ...(issue.schedule.mode === 'unscheduled' ? {} : { scheduleMode: issue.schedule.mode }),
  }
}

/**
 * Reads the schedule a calendar event moves a Work Item to, or why the Work Item cannot take it.
 * Like a Public API schedule update, a move that changes the dates of a Work Item with schedule
 * dependencies is refused, because dependent Work Items need a preview and confirmation.
 *
 * @param principal - Connector actor authorized to update the Work Item.
 * @param teamId - Owning Team.
 * @param workItemId - Team-local Work Item ID.
 * @param current - Stored schedule.
 * @param dates - Inclusive event dates.
 * @returns The new schedule with the Planning fence it was checked against, or the refusal.
 */
async function readConnectorScheduleChange(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  current: WorkItemSchedule,
  dates: { startDate: string, endDate: string },
): Promise<
  | {
    /** The schedule can be written. */
    kind: 'accepted'
    /** New schedule. */
    schedule: WorkItemSchedule
    /** Planning fence of the dependency check, when the dates move. */
    dependencyAuthorizationSnapshot?: WorkItemAuthorizationSnapshot
  }
  | {
    /** The schedule cannot be written. */
    kind: 'rejected'
    /** Why the schedule cannot be written. */
    reason: ConnectorWorkItemRejection
  }
> {
  let schedule: WorkItemSchedule
  try {
    schedule = moveScheduleToCalendarDates(current, dates)
  } catch (error) {
    if (error instanceof ConnectorRuntimeError && error.code === 'ConnectorCalendarDatesInvalid') {
      return { kind: 'rejected', reason: 'calendar-dates-invalid' }
    }
    // An event that spans more than the planning horizon is dates the Work Item cannot take, not
    // a failure of the poll.
    if (error instanceof WorkItemScheduleError && error.code === 'InvalidWorkItemScheduleRange') {
      return { kind: 'rejected', reason: 'calendar-dates-invalid' }
    }
    throw error
  }
  if (!changesWorkItemSchedulePlacement(schedule, current)) return { kind: 'accepted', schedule }
  try {
    return {
      kind: 'accepted',
      schedule,
      dependencyAuthorizationSnapshot: await createDependencyFencedWorkItemAuthorizationSnapshot(
        principal,
        teamId,
        workItemId,
      ),
    }
  } catch (error) {
    if (error instanceof PlanningError && error.code === 'PlanningWorkItemDependencyInUse') {
      return { kind: 'rejected', reason: 'schedule-dependency' }
    }
    throw error
  }
}

/**
 * Moves a Work Item schedule to the dates of its calendar event (ADR 0089). The schedule keeps its
 * mode and calendar policy: a deadline takes the event's last day, a milestone its first day, and
 * a date range both days with the working days counted again. A Work Item without dates gets a
 * deadline for a one-day event and a date range otherwise.
 *
 * @param current - Current schedule.
 * @param dates - Inclusive event dates.
 * @returns The new schedule.
 * @throws ConnectorRuntimeError when the dates hold no working day for a date range.
 */
function moveScheduleToCalendarDates(
  current: WorkItemSchedule,
  dates: { startDate: string, endDate: string },
): WorkItemSchedule {
  const toRange = (): WorkItemSchedule => {
    const durationDays = calculateWorkItemScheduleDurationDays(
      dates.startDate,
      dates.endDate,
      current.calendarPolicy,
    )
    if (durationDays === 0) {
      throw new ConnectorRuntimeError(
        'ConnectorCalendarDatesInvalid',
        'The calendar event covers no working day of the Work Item calendar.',
      )
    }
    return {
      calendarPolicy: current.calendarPolicy,
      ...(current.plannedEffortMinutes === undefined
        ? {}
        : { plannedEffortMinutes: current.plannedEffortMinutes }),
      mode: 'date-range',
      startDate: dates.startDate,
      endDate: dates.endDate,
      durationDays,
    }
  }
  switch (current.mode) {
    case 'due-date':
      return { ...current, dueDate: dates.endDate }
    case 'milestone':
      return { ...current, startDate: dates.startDate, endDate: dates.startDate }
    case 'date-range':
      return toRange()
    case 'unscheduled':
      return dates.startDate === dates.endDate
        ? {
            calendarPolicy: current.calendarPolicy,
            ...(current.plannedEffortMinutes === undefined
              ? {}
              : { plannedEffortMinutes: current.plannedEffortMinutes }),
            mode: 'due-date',
            dueDate: dates.endDate,
          }
        : toRange()
  }
}

/** Encrypted idempotency receipt から tenant/resource-bound snapshot を復元します。 */
function readConnectorWorkItemReplay(
  value: unknown,
  teamId: string,
  workItemId: string,
) {
  if (!isRecord(value) || value.status !== 200 || value.body === undefined) {
    throw new ConnectorRuntimeError(
      'ConnectorWorkItemReceiptInvalid',
      'Connector Work Item idempotency receipt is invalid.',
    )
  }
  const issue = toTeamIssueResponseItem(value.body)
  if (issue.teamId !== teamId || issue.id !== workItemId) {
    throw new ConnectorRuntimeError(
      'ConnectorWorkItemReceiptInvalid',
      'Connector Work Item idempotency receipt belongs to another resource.',
    )
  }
  return toConnectorWorkItemSnapshot(issue)
}

/** Current membership と integration 管理権限を OAuth callback 時に再評価します。 */
function createConnectorOAuthCallbackAuthorizer(): ConnectorOAuthCallbackAuthorizer {
  return {
    async authorize(workspaceId, userId) {
      const principal = await resolveConnectorActorPrincipal(
        workspaceId,
        userId,
        { permission: 'workspace.manage' },
      )
      requireWorkspaceBusinessWrite(principal)
      if (
        principal.enterprisePermissions === undefined &&
        principal.workspaceRole !== 'owner' &&
        principal.workspaceRole !== 'admin'
      ) {
        throw new PublicApiServiceError(
          403,
          'forbidden',
          'Current Workspace administrator access is required to connect providers.',
        )
      }
    },
  }
}

/** Environment に provider がある場合だけ production connector runtime を構築します。 */
function createConfiguredConnectorRuntime(
  environment: NodeJS.ProcessEnv,
): ConnectorRuntimeBundle | undefined {
  const encodedConfiguration = environment.MUKUROJI_CONNECTOR_PROVIDERS_JSON?.trim()
  if (!hasConfiguredConnectorProviders(encodedConfiguration)) return undefined
  const registry = createOAuthConnectorRegistryFromEnvironment({
    environment,
  })
  const signingSecret = environment.CONNECTOR_OAUTH_STATE_SIGNING_SECRET?.trim()
  if (!signingSecret) {
    throw new TypeError(
      'CONNECTOR_OAUTH_STATE_SIGNING_SECRET is required when connectors are configured.',
    )
  }
  const originSigningSecret = environment.CONNECTOR_SYNC_ORIGIN_SIGNING_SECRET?.trim()
  if (!originSigningSecret) {
    throw new TypeError(
      'CONNECTOR_SYNC_ORIGIN_SIGNING_SECRET is required when connectors are configured.',
    )
  }
  const state = new ConnectorOAuthStateManager({
    store: createDynamoDbConnectorOAuthStateStoreFromEnvironment(environment),
    protector: createDefaultSecretProtector(),
    signingSecret,
    previousSigningSecrets: readConnectorOAuthStatePreviousSigningSecrets(
      environment.CONNECTOR_OAUTH_STATE_PREVIOUS_SIGNING_SECRETS_JSON,
    ),
  })
  const persistence = createDynamoDbConnectorSyncPersistenceFromEnvironment(environment)
  let authorization: ConnectorAuthorizationRuntime | undefined
  const health = createForwardingClient<ConnectorSyncHealthReporter>(() => {
    if (!authorization) {
      throw new ConnectorRuntimeError(
        'ConnectorRuntimeUnavailable',
        'Connector authorization runtime is not initialized.',
        { retryable: true },
      )
    }
    return authorization
  })
  const syncEngine = new ConnectorSyncEngine({
    platform: createForwardingClient(() => ({
      readConnectorLifecycleSnapshot: (request) =>
        developerPlatformDependencies.connectors
          .readConnectorLifecycleSnapshot(request),
      readConnectorCredential: (request) =>
        developerPlatformDependencies.connectors.readConnectorCredential(request),
      updateConnectorStatus: (request) =>
        developerPlatformDependencies.connectors.updateConnectorStatus(request),
      recoverConnector: (request) =>
        developerPlatformDependencies.connectors.recoverConnector(request),
      claimConnectorCredentialRefresh: (request) =>
        developerPlatformDependencies.connectors
          .claimConnectorCredentialRefresh(request),
      releaseConnectorCredentialRefresh: (request) =>
        developerPlatformDependencies.connectors
          .releaseConnectorCredentialRefresh(request),
      listExternalWorkItemLinks: (request) =>
        developerPlatformDependencies.externalLinks
          .listExternalWorkItemLinks(request),
    })),
    registry,
    workItems: createCanonicalConnectorWorkItemGateway(),
    persistence,
    health,
    originSigningSecret,
    previousOriginSigningSecrets: readConnectorSyncOriginPreviousSigningSecrets(
      environment.CONNECTOR_SYNC_ORIGIN_PREVIOUS_SIGNING_SECRETS_JSON,
    ),
  })
  authorization = new ConnectorAuthorizationRuntime({
    platform: createForwardingClient(() => developerPlatformDependencies.connectors),
    registry,
    state,
    callbackAuthorizer: createConnectorOAuthCallbackAuthorizer(),
    conflicts: createConnectorConflictRuntime(syncEngine),
    reauthorizationReturnUrl:
      environment.CONNECTOR_REAUTHORIZATION_RETURN_URL?.trim() ??
        '/settings?developerSection=connectors',
  })
  return { authorization, syncEngine, providers: registry.listProviders() }
}

/** OAuth state key rotation の grace period に使う旧 secret JSON array を検証します。 */
function readConnectorOAuthStatePreviousSigningSecrets(
  value: string | undefined,
) {
  if (!value?.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      !Array.isArray(parsed) ||
      parsed.length > 3 ||
      parsed.some((secret) => typeof secret !== 'string' || !secret.trim())
    ) {
      throw new TypeError()
    }
    return parsed.map((secret) => secret.trim())
  } catch {
    throw new TypeError(
      'CONNECTOR_OAUTH_STATE_PREVIOUS_SIGNING_SECRETS_JSON must be a JSON array of up to three non-empty strings.',
    )
  }
}

/**
 * Parses previous Connector origin signing secrets used during key rotation.
 *
 * @param value - Optional JSON array from configuration.
 * @returns Up to three validated previous secrets.
 */
export function readConnectorSyncOriginPreviousSigningSecrets(
  value: string | undefined,
) {
  if (!value?.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length > 3) throw new TypeError()
    const secrets = parsed.map((secret) => {
      if (typeof secret !== 'string') throw new TypeError()
      return secret.trim()
    })
    if (secrets.some((secret) => Buffer.byteLength(secret, 'utf8') < 32)) {
      throw new TypeError()
    }
    return secrets
  } catch {
    throw new TypeError(
      'CONNECTOR_SYNC_ORIGIN_PREVIOUS_SIGNING_SECRETS_JSON must be a JSON array of up to three strings containing at least 32 bytes.',
    )
  }
}

/** Empty configuration で connector routes を fail-closed に保ちます。 */
function hasConfiguredConnectorProviders(value: string | undefined) {
  if (!value) return false
  try {
    const parsed: unknown = JSON.parse(value)
    return !Array.isArray(parsed) || parsed.length > 0
  } catch {
    return true
  }
}

/**
 * Warm Lambda invocation 間で成功値を短時間共有し、一時障害後は bounded backoff で再取得します。
 */
const connectorRuntimeBundleCache = createConnectorRuntimeCache({
  async load() {
    return createConfiguredConnectorRuntime(
      await loadConnectorRuntimeEnvironment(
        loadServerConfig().environment,
        createSecretsManagerConnectorRuntimeSecretLoader(),
      ),
    )
  },
})

/** Secrets Manager-backed connector runtime を TTL と bounded retry 付きで構築します。 */
async function getConfiguredConnectorRuntimeBundle() {
  return connectorRuntimeBundleCache.get()
}

/** 設定済み OAuth runtime を返し、未設定なら secret-free error で fail-closed にします。 */
async function requireConfiguredConnectorAuthorization() {
  const runtime = await getConfiguredConnectorRuntimeBundle()
  if (!runtime) {
    throw new ConnectorRuntimeError(
      'ConnectorRuntimeUnavailable',
      'Connector provider authorization is not configured.',
      { retryable: true },
    )
  }
  return runtime.authorization
}

/**
 * Lazily loads the configured synchronization engine for Connector workers.
 *
 * @returns The configured Connector synchronization engine.
 */
export async function requireConfiguredConnectorSyncEngine() {
  const runtime = await getConfiguredConnectorRuntimeBundle()
  if (!runtime) {
    throw new ConnectorRuntimeError(
      'ConnectorRuntimeUnavailable',
      'Connector synchronization is not configured.',
      { retryable: true },
    )
  }
  return runtime.syncEngine
}

/**
 * Lists the connector providers configured in this runtime, or none when connectors are not set up.
 *
 * @returns Provider IDs that can start a new connection.
 */
async function listConfiguredConnectorProviders() {
  return (await getConfiguredConnectorRuntimeBundle())?.providers ?? []
}

/** Public router が module-load secret read なしで利用する OAuth runtime proxy です。 */
const lazyConnectorAuthorization: ConnectorAuthorizationService = {
  async begin(principal, input, operationId) {
    return (await requireConfiguredConnectorAuthorization())
      .begin(principal, input, operationId)
  },
  async completeCallback(input, actor) {
    return (await requireConfiguredConnectorAuthorization()).completeCallback(input, actor)
  },
  async abortCallback(input, actor) {
    return (await requireConfiguredConnectorAuthorization()).abortCallback(input, actor)
  },
  async reauthorize(principal, installationId, operationId) {
    return (await requireConfiguredConnectorAuthorization())
      .reauthorize(principal, installationId, operationId)
  },
  async disconnect(principal, installationId) {
    return (await requireConfiguredConnectorAuthorization())
      .disconnect(principal, installationId)
  },
  async listConflicts(principal, input) {
    return (await requireConfiguredConnectorAuthorization())
      .listConflicts(principal, input)
  },
  async resolveConflict(principal, conflictId, input) {
    return (await requireConfiguredConnectorAuthorization())
      .resolveConflict(principal, conflictId, input)
  },
  /**
   * Creates the provider resource of a new link through the sync engine.
   *
   * @param input - Workspace, installation, Work Item, resource type, and operation ID.
   * @returns The resource's ID and URL, and the baseline that pairs it with the Work Item
   *   revision it was created from.
   */
  async createLinkedResource(input) {
    const resource = await (await requireConfiguredConnectorSyncEngine()).createLinkedResource(input)
    return {
      externalId: resource.record.externalId,
      externalUrl: resource.record.externalUrl,
      baseline: resource,
    }
  },
  /**
   * Records the baseline of a link created with `createLinkedResource` as its first synchronized
   * state, carrying the Work Item revision the resource was created from.
   *
   * @param input - Workspace, created link, and baseline.
   * @returns Nothing.
   */
  async initializeLinkedResourceSync(input) {
    await (await requireConfiguredConnectorSyncEngine()).initializeLinkedResourceSync({
      workspaceId: input.workspaceId,
      link: input.link,
      resource: input.baseline,
    })
  },
}

async function requirePublicImportPermission(
  principal: WorkspacePrincipal,
  input: PublicImportSourceInput,
) {
  const permission = await requireTeamPermission(principal, input.teamId, 'member')
  requireAssignedProjectPermission(
    principal,
    permission,
    input.assignedProjectId,
    'member',
  )
  return permission
}

/**
 * Validates an import source against the current permissions and Team configuration.
 *
 * @param principal - Workspace principal running the import.
 * @param input - Import source, Team, and mapping.
 * @param calendarPolicy - Calendar policy for rows without one. A queued execution passes the
 *   policy it pinned, so a retry keeps each row's request digest; otherwise the current Workspace
 *   working calendar is read.
 * @param options - Checks only a dry run makes.
 * @param options.checkTeamLinkCapacity - Whether to count the links the Team already stores
 *   against its limit. Only a dry run does: once the worker has applied some of the import's
 *   links, the stored count already includes them, so a retry would count them twice.
 * @returns The dry-run report and the valid row inputs.
 */
async function validatePublicImport(
  principal: WorkspacePrincipal,
  input: PublicImportSourceInput,
  calendarPolicy?: WorkItemScheduleCalendarPolicy,
  options: { checkTeamLinkCapacity?: boolean } = {},
) {
  const permission = await requirePublicImportPermission(principal, input)
  const configuration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
    principal.directoryId,
    input.teamId,
  )
  const preview = previewWorkItemImport(
    input.format,
    input.source.content,
    input.mapping,
    calendarPolicy ?? await readWorkspaceWorkItemCalendarPolicy(principal.directoryId, { teamId: input.teamId }),
  )
  const errorsByRow = new Map<number, ImportRowError[]>(
    preview.rows.map((row) => [row.row, [...row.errors]]),
  )
  const mappedByRow = new Map<number, Record<string, unknown>>()
  const validInputs: Array<{ row: number; input: CreateWorkItemInput; origin?: ExternalWorkItemOrigin }> = []
  const linkRows = new Map<number, WorkItemImportLinkRow>()
  const assigneeValidations = new Map<
    string,
    ReturnType<typeof requireActiveWorkspaceAssignee>
  >()
  // People may be written by e-mail address or display name, as MS Project resources are; the
  // members are read only when a row uses a display name.
  const matchMember = createWorkItemImportMemberMatcher(
    preview.rows.some((row) => row.input !== undefined && namesImportMemberByDisplayName(row.input))
      ? await workspaceDependencies.workspaceAccess.listActiveMembers(principal.directoryId)
      : undefined,
  )
  // A row's criteria are created with the Work Item, so a status that requires them is judged with
  // them; the later criteria link then finds them in place and changes nothing.
  const acceptanceCriteriaByRow = readWorkItemImportRowAcceptanceCriteria(preview.links)
  for (const row of preview.rows) {
    if (!row.input) continue
    const matched = matchWorkItemImportPeople(row.input, matchMember)
    if ('mismatches' in matched) {
      errorsByRow.get(row.row)?.push(...matched.mismatches.map((mismatch) => toWorkItemImportMemberError(row.row, mismatch)))
      continue
    }
    const rowAcceptanceCriteria = acceptanceCriteriaByRow.get(row.row)
    const candidate: CreateWorkItemInput = {
      ...matched.people,
      ...(row.input.assignedProjectId === undefined && input.assignedProjectId
        ? { assignedProjectId: input.assignedProjectId }
        : {}),
      ...(rowAcceptanceCriteria ? { acceptanceCriteria: rowAcceptanceCriteria } : {}),
    }
    mappedByRow.set(row.row, { ...candidate })
    try {
      const normalized = normalizeTeamIssueInput(candidate, permission.team)
      requireAssignedProjectPermission(
        principal,
        permission,
        readAssignedProjectId(normalized.assignedProjectId),
        'member',
      )
      const configured = await prepareConfiguredCreateWorkItem(
        principal.directoryId,
        input.teamId,
        normalized,
        configuration,
        CREDENTIAL_WORKFLOW_RULE_PRINCIPAL,
      )
      const assigneeUserId = readTeamIssueAssigneeUserId(configured)
      let assigneeValidation = assigneeValidations.get(assigneeUserId)
      if (!assigneeValidation) {
        assigneeValidation = requireActiveWorkspaceAssignee(
          principal.directoryId,
          assigneeUserId,
        )
        assigneeValidations.set(assigneeUserId, assigneeValidation)
      }
      await assigneeValidation
      await readContributorAssignmentChange(principal.directoryId, configured, configuration, [])
      linkRows.set(row.row, {
        row: row.row,
        workItemTypeId: typeof configured.workItemTypeId === 'string' ? configured.workItemTypeId : '',
        ...(typeof configured.assignedProjectId === 'string' && configured.assignedProjectId
          ? { assignedProjectId: configured.assignedProjectId }
          : {}),
        schedule: candidate.schedule,
      })
      validInputs.push({ row: row.row, input: candidate, ...(row.origin ? { origin: row.origin } : {}) })
    } catch (error) {
      const rowError = toImportRowError(error, row.row)
      if (!rowError) throw error
      errorsByRow.get(row.row)?.push(rowError)
    }
  }
  for (const error of await validateWorkItemImportLinks(
    principal,
    input.teamId,
    configuration,
    preview.links,
    linkRows,
    options.checkTeamLinkCapacity === true,
  )) {
    errorsByRow.get(error.row)?.push(error)
  }
  const errors = [...errorsByRow.values()].flat()
  const invalidRowIds = new Set(errors.map((error) => error.row))
  const report: ImportDryRunReport = {
    valid: invalidRowIds.size === 0,
    totalRows: preview.totalRows,
    validRows: preview.totalRows - invalidRowIds.size,
    invalidRows: invalidRowIds.size,
    errors,
    sample: preview.rows.slice(0, 20).map((row) => {
      const rowErrors = errorsByRow.get(row.row) ?? []
      return {
        row: row.row,
        input: {},
        mapped: mappedByRow.get(row.row) ?? {},
        valid: rowErrors.length === 0,
        errors: rowErrors,
      }
    }),
  }
  return {
    report,
    validInputs: validInputs.filter((row) => !invalidRowIds.has(row.row)),
    links: preview.links satisfies WorkItemImportLink[],
  }
}

async function requireImportJob(workspaceId: string, jobId: string) {
  const job = (await developerPlatformDependencies.imports.listImportJobs(workspaceId))
    .find((candidate) => candidate.id === jobId)
  if (!job) {
    throw new WorkItemImportError('ImportJobNotFound', 'Import job was not found.')
  }
  return job
}

function createWorkItemImportJobLifecycle() {
  return {
    async markRunning(execution: WorkItemImportExecution) {
      const job = await requireImportJob(execution.workspaceId, execution.jobId)
      if (job.status === 'running' || job.status === 'completed') return
      if (job.status !== 'queued') {
        throw new WorkItemImportError(
          'ImportJobTerminal',
          'Import job cannot be started from its current state.',
        )
      }
      await developerPlatformDependencies.imports.updateImportJob({
        workspaceId: execution.workspaceId,
        jobId: execution.jobId,
        status: 'running',
      })
    },

    async markCompleted(
      execution: WorkItemImportExecution,
      report: ImportReport,
    ) {
      const job = await requireImportJob(execution.workspaceId, execution.jobId)
      if (job.status === 'completed') return
      if (job.status !== 'running') {
        throw new WorkItemImportError(
          'ImportJobTerminal',
          'Import job cannot be completed from its current state.',
        )
      }
      await developerPlatformDependencies.imports.updateImportJob({
        workspaceId: execution.workspaceId,
        jobId: execution.jobId,
        status: 'completed',
        report: createStoredWorkItemImportReport(report),
      })
    },

    async markFailed(
      execution: WorkItemImportExecution,
      problem: ApiProblem,
      report?: ImportReport,
    ) {
      const job = await requireImportJob(execution.workspaceId, execution.jobId)
      if (job.status === 'failed' || job.status === 'completed' || job.status === 'cancelled') {
        return
      }
      await developerPlatformDependencies.imports.updateImportJob({
        workspaceId: execution.workspaceId,
        jobId: execution.jobId,
        status: 'failed',
        ...(report ? { report: createStoredWorkItemImportReport(report) } : {}),
        error: problem,
      })
    },

    async markCancelled(execution: WorkItemImportExecution) {
      const job = await requireImportJob(execution.workspaceId, execution.jobId)
      if (job.status === 'cancelled' || job.status === 'completed' || job.status === 'failed') {
        return
      }
      await developerPlatformDependencies.imports.updateImportJob({
        workspaceId: execution.workspaceId,
        jobId: execution.jobId,
        status: 'cancelled',
      })
    },
  }
}

async function resolveWorkItemImportPrincipal(execution: WorkItemImportExecution) {
  return resolveDeveloperManagementPrincipal({
    workspaceId: execution.workspaceId,
    userId: execution.createdByUserId,
    capabilities: {
      canManageCredentials: false,
      canManageWebhooks: false,
      canManageIntegrations: false,
      canImport: true,
      canExport: false,
    },
  }, {
    permission: 'work-items.write',
    teamId: execution.teamId,
    ...(execution.assignedProjectId
      ? { projectId: execution.assignedProjectId }
      : {}),
    evaluateProjectScopes: true,
  })
}

/**
 * Determines whether a Workspace role may manage Work Item imports.
 *
 * @param role - Current Workspace role.
 * @returns Whether import management is allowed.
 */
export function canManageWorkItemImports(role: WorkspaceRole) {
  return role === 'owner' || role === 'admin'
}

async function requireWorkItemImportExecutionAuthorization(
  principal: WorkspacePrincipal,
  execution: WorkItemImportExecution,
) {
  const enterpriseEvaluation = principal.enterpriseAuthorizationEvaluation
  const canManageImport = enterpriseEvaluation
    ? evaluateEnterpriseAccess({
        permission: 'workspace.manage',
        principal: enterpriseEvaluation.principal,
        assignments: enterpriseEvaluation.assignments,
        customRoles: enterpriseEvaluation.snapshot.customRoles,
        groupMappings: enterpriseEvaluation.groupMappings,
        resource: {
          workspaceId: principal.directoryId,
          kind: 'workspace',
        },
      }).allowed
    : canManageWorkItemImports(principal.workspaceRole)
  if (!canManageImport) {
    throw new WorkItemImportError(
      'ImportManagementAccessRevoked',
      'Import management access is no longer available.',
    )
  }
  requireWorkspaceBusinessWrite(principal)
  const permission = await requireTeamPermission(principal, execution.teamId, 'member')
  requireAssignedProjectPermission(
    principal,
    permission,
    execution.assignedProjectId,
    'member',
  )
}

async function authorizeWorkItemImportExecution(execution: WorkItemImportExecution) {
  try {
    const principal = await resolveWorkItemImportPrincipal(execution)
    await requireWorkItemImportExecutionAuthorization(principal, execution)
  } catch (error) {
    throw toWorkItemImportWorkerError(error)
  }
}

/**
 * Maps a Work Item import failure to retryable or terminal worker semantics.
 *
 * @param error - Unknown failure raised by a downstream port.
 * @returns The original retryable failure or a stable Work Item import error.
 */
export function toWorkItemImportWorkerError(error: unknown): unknown {
  if (error instanceof WorkItemImportError) return error
  const mapped = mapPublicApiAdapterError(error)
  if (!mapped || mapped.retryable || mapped.status >= 500) return error
  const errorCode = error && typeof error === 'object' && 'code' in error &&
      typeof error.code === 'string'
    ? error.code
    : undefined
  if (
    mapped.status === 409 &&
    (errorCode === 'WorkItemConfigurationRevisionConflict' ||
      errorCode === 'WorkItemAuthorizationChanged' ||
      errorCode === 'WorkItemRevisionConflict' ||
      errorCode === 'WorkItemRelationGraphConflict' ||
      errorCode === 'PlanningRevisionConflict' ||
      errorCode === 'ConditionalCheckFailedException')
  ) {
    return new WorkItemImportError(
      'ImportConcurrentMutation',
      'Import encountered a concurrent state change and will retry.',
      true,
    )
  }
  if (mapped.status === 401 || mapped.status === 403 || mapped.status === 404) {
    return new WorkItemImportError(
      'ImportAuthorizationRejected',
      'Import is no longer authorized by current Workspace, Team, or Project access.',
    )
  }
  return new WorkItemImportError(
    'ImportValidationRejected',
    'Import source no longer passes current validation.',
  )
}

/**
 * Creates application dependencies for the durable Work Item import worker.
 *
 * @returns Worker ports bound to the active dependency context.
 */
export function createWorkItemImportWorkerDependencies(): WorkItemImportWorkerDependencies {
  return {
    executions: developerPlatformDependencies.workItemImportExecutions,
    sources: developerPlatformDependencies.workItemImportSources,
    jobs: createWorkItemImportJobLifecycle(),
    authorize: authorizeWorkItemImportExecution,
    async assertTenantEnabled(execution) {
      try {
        await workspaceDependencies.tenantLifecycleEnforcement.assertActive(execution.workspaceId)
      } catch (error) {
        if (
          error instanceof TenantAdministrationError &&
          error.code === 'TenantAdministrationNotInitialized'
        ) {
          await initializeLegacyTenantAdministration(execution.workspaceId)
          try {
            await workspaceDependencies.tenantLifecycleEnforcement.assertActive(execution.workspaceId)
            return
          } catch (retryError) {
            if (
              retryError instanceof TenantAdministrationError &&
              retryError.code === 'TenantAdministrationNotInitialized'
            ) {
              throw new WorkItemImportError(
                'ImportTenantUnavailable',
                'Tenant administration is still initializing; the import can be retried.',
                true,
              )
            }
            if (
              retryError instanceof TenantAdministrationError &&
              (
                retryError.code === 'TenantClosing' ||
                retryError.code === 'TenantClosed'
              )
            ) {
              throw new WorkItemImportError(
                'ImportTenantUnavailable',
                'The tenant can no longer execute Developer Platform imports.',
              )
            }
            throw retryError
          }
        }
        if (
          error instanceof TenantAdministrationError &&
          (
            error.code === 'TenantClosing' ||
            error.code === 'TenantClosed'
          )
        ) {
          throw new WorkItemImportError(
            'ImportTenantUnavailable',
            'The tenant can no longer execute Developer Platform imports.',
          )
        }
        if (error instanceof TenantAdministrationError) {
          throw error
        }
        throw error
      }
    },
    async validate(execution, sourceContent) {
      try {
        const principal = await resolveWorkItemImportPrincipal(execution)
        // Rows keep the calendar pinned when the job was staged, so a retry hashes the same input.
        // An execution staged before the calendar was pinned validated its rows with the default.
        const validation = await validatePublicImport(principal, {
          format: execution.format,
          source: {
            fileName: execution.format === 'csv' ? 'import.csv' : 'import.json',
            mediaType: execution.format === 'csv' ? 'text/csv' : 'application/json',
            content: sourceContent,
          },
          teamId: execution.teamId,
          ...(execution.assignedProjectId
            ? { assignedProjectId: execution.assignedProjectId }
            : {}),
          mapping: execution.mapping,
        }, execution.defaultCalendarPolicy ?? DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY)
        return { report: validation.report, rows: validation.validInputs, links: validation.links }
      } catch (error) {
        throw toWorkItemImportWorkerError(error)
      }
    },
    async createWorkItem(request) {
      try {
        const authorization = await resolveStableWorkItemAuthorization(
          request.execution.workspaceId,
          async () => await resolveWorkItemImportPrincipal(request.execution),
          async (principal) => {
            await requireWorkItemImportExecutionAuthorization(
              principal,
              request.execution,
            )
          },
        )
        await createCanonicalPublicWorkItem(
          authorization.principal,
          request.execution.teamId,
          request.input,
          {
            requestId: `import-worker-${createHash('sha256')
              .update(request.execution.jobId)
              .digest('hex')
              .slice(0, 20)}`,
            idempotencyKey: request.idempotencyKey,
            correlationId: request.execution.jobId,
          },
          '/api/developer/imports',
          {
            issueId: request.workItemId,
            requestDigest: request.requestDigest,
          },
          authorization.authorizationSnapshot,
          // Rows keep the Team calendar pinned when the job was staged (ADR 0058).
          true,
          request.origin,
        )
      } catch (error) {
        throw toWorkItemImportWorkerError(error)
      }
    },
    /**
     * Applies one link of an import after every row exists, as the importer currently may.
     *
     * @param request - Link, the execution it belongs to, and the Work Item ID of each row.
     * @returns Nothing; a failure is mapped to retryable or terminal worker semantics.
     */
    async applyLink(request) {
      try {
        const authorization = await resolveStableWorkItemAuthorization(
          request.execution.workspaceId,
          async () => await resolveWorkItemImportPrincipal(request.execution),
          async (principal) => {
            await requireWorkItemImportExecutionAuthorization(principal, request.execution)
          },
        )
        const idempotencyKey = `import-link-${request.linkIdentity.slice(0, 48)}`
        await applyWorkItemImportLink({
          principal: authorization.principal,
          teamId: request.execution.teamId,
          link: request.link,
          workItemIdForRow: request.workItemIdForRow,
          linkIdentity: request.linkIdentity,
          authorizationSnapshot: authorization.authorizationSnapshot,
          audit: createPublicMutationAuditContext(authorization.principal, {
            requestId: `import-worker-${createHash('sha256')
              .update(request.execution.jobId)
              .digest('hex')
              .slice(0, 20)}`,
            idempotencyKey,
            correlationId: request.execution.jobId,
          }, {
            method: 'POST',
            path: '/api/developer/imports',
            body: { teamId: request.execution.teamId, link: request.link },
          }),
        })
      } catch (error) {
        throw toWorkItemImportWorkerError(error)
      }
    },
    now: () => new Date(),
    createLeaseOwner: randomUUID,
    queue: developerPlatformDependencies.workItemImportQueue,
  }
}

/**
 * Builds the progress of an import from its durable execution.
 *
 * Steps are numbered rows first and then links, so the checkpoint splits into the two counts.
 * A completed job counts every step even when its execution has already expired.
 *
 * @param job - Public import job.
 * @param execution - Worker execution of the job, if one exists.
 * @returns The job's progress.
 */
function createImportJobProgress(
  job: ImportJob,
  execution: WorkItemImportExecution | undefined,
): ImportJobProgress {
  const planned = execution?.plannedSteps ??
    (job.report ? { rows: job.report.totalRows, links: undefined } : undefined)
  const checkpoint = execution?.checkpointRow ?? 0
  const completed = job.status === 'completed' && !job.dryRun
  const totalRows = planned?.rows
  const totalLinks = planned?.links
  const processedRows = completed && totalRows !== undefined
    ? totalRows
    : Math.min(checkpoint, totalRows ?? checkpoint)
  const processedLinks = completed && totalLinks !== undefined
    ? totalLinks
    : totalRows === undefined ? 0 : Math.max(0, checkpoint - totalRows)
  return {
    jobId: job.id,
    status: job.status,
    ...(totalRows !== undefined ? { totalRows } : {}),
    processedRows,
    ...(totalLinks !== undefined ? { totalLinks } : {}),
    processedLinks,
  }
}

function toImportRowError(error: unknown, row: number): ImportRowError | undefined {
  if (
    error instanceof ProjectDataError ||
    error instanceof WorkspaceAccessError ||
    error instanceof WorkItemConfigurationError ||
    error instanceof DocumentError ||
    error instanceof CognitoServiceError
  ) {
    if (error.status >= 500) return undefined
    return { row, code: error.code, message: error.message }
  }
  return undefined
}

function matchesImportJobInput(
  job: ImportJob,
  input: PublicImportSourceInput,
) {
  return job.format === input.format &&
    job.teamId === input.teamId &&
    job.assignedProjectId === input.assignedProjectId &&
    JSON.stringify(job.mapping) === JSON.stringify(input.mapping)
}

/**
 * Maps a rejected workflow rule to the Public API problem, one `errors[]` entry per unmet rule.
 *
 * @param error - Workflow rule rejection raised while preparing the change.
 * @returns `403 forbidden` when an actor rule is unmet, otherwise `409 conflict`.
 */
export function toPublicWorkflowRuleError(error: WorkflowRuleError): PublicApiServiceError {
  // An actor rule is `forbidden` and a required field `conflict`; each unmet rule is one entry.
  const forbidden = error.status === 403
  return new PublicApiServiceError(
    forbidden ? 403 : 409,
    forbidden ? 'forbidden' : 'conflict',
    error.message,
    false,
    error.unmetConditions.map((condition) => ({
      // The pointer names the field to fill, so an agent can act on it without reading the message.
      pointer: condition.rule === 'transition-actor'
        ? '/workflowStatusId'
        : condition.rule === 'required-custom-field'
          ? `/customFieldValues/${condition.customFieldId}`
          : condition.field === 'due-date' ? '/schedule' : '/acceptanceCriteria',
      code: condition.rule === 'transition-actor' ? 'transition_actor_denied' : 'status_field_required',
      message: `${condition.rule === 'required-custom-field'
        ? condition.customFieldId
        : condition.rule === 'required-field'
          ? condition.field
          : condition.allowedActorRoles.join(',')}: ${condition.message}`,
    })),
  )
}

/**
 * Creates an actor-scoped import row identity and payload digest.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param actorUserId - Importing actor identifier.
 * @param context - Public mutation idempotency context.
 * @param teamId - Target Team identifier.
 * @param input - Canonical Work Item creation input.
 * @returns Deterministic Work Item identity and request digest.
 */
export function createImportRowCreateIdentity(
  workspaceId: string,
  actorUserId: string,
  context: PublicMutationContext,
  teamId: string,
  input: CreateWorkItemInput,
): IdempotentWorkItemCreate {
  const identityDigest = createHash('sha256')
    .update(`${workspaceId}\n${actorUserId}\n${context.idempotencyKey}\n${teamId}`)
    .digest('hex')
  const requestDigest = createHash('sha256')
    .update(
      `${workspaceId}\n${actorUserId}\n${context.idempotencyKey}\n` +
        `${teamId}\n${stableDigestStringify(input)}`,
    )
    .digest('hex')
  return {
    issueId: `import-${identityDigest.slice(0, 48)}`,
    requestDigest,
  }
}

function createPublicApiWorkItemCreateIdentity(
  workspaceId: string,
  credentialId: string,
  context: PublicMutationContext,
  teamId: string,
  input: PublicCreateWorkItemInput | Omit<CreatePublicWorkItemRequest, 'teamId'>,
): IdempotentWorkItemCreate {
  const requestIdentity =
    `${workspaceId}\n${credentialId}\n${context.idempotencyKey}\n${teamId}`
  const identityDigest = createHash('sha256')
    .update(`public-work-item-v1\n${requestIdentity}`)
    .digest('hex')
  const requestDigest = createHash('sha256')
    .update(
      `public-work-item-v1\n${requestIdentity}\n${stableDigestStringify(input)}`,
    )
    .digest('hex')
  return {
    issueId: `api-${identityDigest.slice(0, 48)}`,
    requestDigest,
  }
}

async function failImportJobBestEffort(
  workspaceId: string,
  jobId: string,
  error: unknown,
) {
  try {
    await developerPlatformDependencies.imports.updateImportJob({
      workspaceId,
      jobId,
      status: 'failed',
      error: toImportApiProblem(error),
    })
  } catch (updateError) {
    const failure = mapPublicApiAdapterError(updateError)
    console.error('Failed to persist import job failure.', {
      code: failure?.code ?? 'internal_error',
      status: failure?.status ?? 500,
    })
  }
}

function toImportApiProblem(error: unknown): ApiProblem {
  const mapped = mapPublicApiAdapterError(error)
  const normalized = mapped ?? new PublicApiServiceError(
    500,
    'internal_error',
    'Import failed unexpectedly.',
    true,
  )
  return {
    type: `https://docs.mukuroji.app/problems/${normalized.code}`,
    title: normalized.code,
    status: normalized.status,
    code: normalized.code,
    detail: normalized.message,
    requestId: 'import-job',
    retryable: normalized.retryable,
  }
}

function mapPublicApiAdapterError(error: unknown) {
  if (error instanceof PublicApiServiceError) return error
  if (error instanceof ConnectorRuntimeError) {
    const status = error.providerStatus === 429
      ? 429
      : error.retryable
        ? 503
        : error.authorizationRequired
          ? 409
          : error.code.includes('NotFound')
            ? 404
            : error.code.includes('Conflict') ||
                error.code.includes('Changed') ||
                error.code.includes('Mismatch') ||
                error.code.includes('Consumed')
              ? 409
              : 400
    const code = status === 429
      ? 'rate_limited'
      : status === 503
        ? 'temporarily_unavailable'
        : status === 404
          ? 'not_found'
          : status === 409
            ? 'conflict'
            : 'validation_failed'
    return new PublicApiServiceError(status, code, error.message, error.retryable)
  }
  if (error instanceof WorkItemImportError) {
    return new PublicApiServiceError(
      error.retryable ? 503 : 409,
      error.retryable ? 'temporarily_unavailable' : 'conflict',
      error.retryable
        ? 'Import could not be queued because a durable dependency is temporarily unavailable.'
        : error.message,
      error.retryable,
    )
  }
  if (error instanceof WorkItemTransferError) {
    return new PublicApiServiceError(
      error.status,
      error.status >= 500 ? 'temporarily_unavailable' : 'validation_failed',
      error.message,
      error.status >= 500,
    )
  }
  if (error instanceof WorkflowRuleError) return toPublicWorkflowRuleError(error)
  if (error instanceof WorkItemCompletionGateError) {
    // `ApiProblem.code` stays `conflict`; each unmet Gate condition is one `gate_not_satisfied` entry.
    return new PublicApiServiceError(
      409,
      'conflict',
      error.message,
      false,
      error.unmetConditions.map((condition) => ({
        pointer: '',
        code: 'gate_not_satisfied',
        message: `${condition.condition}: ${condition.message}`,
      })),
    )
  }
  if (
    error instanceof ProjectDataError ||
    error instanceof WorkspaceAccessError ||
    error instanceof WorkItemConfigurationError ||
    error instanceof PlanningError ||
    error instanceof CollaborationError ||
    error instanceof DocumentError ||
    error instanceof CognitoServiceError
  ) {
    const code = error.status === 401
      ? 'invalid_credentials'
      : error.status === 403
        ? 'forbidden'
        : error.status === 404
          ? 'not_found'
          : error.status === 409
            ? 'conflict'
            : error.status >= 500
              ? 'temporarily_unavailable'
              : 'validation_failed'
    return new PublicApiServiceError(error.status, code, error.message, error.status >= 500)
  }
  return undefined
}

function getPublicApiCursorSecret() {
  return loadServerConfig().publicApiCursorSecret
}

/**
 * Registers the public API HTTP routes on the shared route application.
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerPublicApiRoutes(routeApp: Hono): void {
  const serverConfig = loadServerConfig()
  if (!serverConfig.runtimeRole) {
    const { connectorOAuthWebOrigin } = serverConfig
    const publicApiDependencies: PublicApiDependencies = {
      apiKeys: createForwardingClient(() => developerPlatformDependencies.apiKeys),
      oauthCredentials: createForwardingClient(
        () => developerPlatformDependencies.oauthCredentials,
      ),
      webhookSubscriptions: createForwardingClient(
        () => developerPlatformDependencies.webhookSubscriptions,
      ),
      webhookDeliveries: createForwardingClient(
        () => developerPlatformDependencies.webhookDeliveries,
      ),
      connectors: createForwardingClient(() => developerPlatformDependencies.connectors),
      externalLinks: createForwardingClient(
        () => developerPlatformDependencies.externalLinks,
      ),
      imports: createForwardingClient(() => developerPlatformDependencies.imports),
      idempotency: createForwardingClient(
        () => developerPlatformDependencies.idempotency,
      ),
      rateLimits: createForwardingClient(() => developerPlatformDependencies.rateLimits),
      enforceActiveWorkspace: async (workspaceId) => {
        await enforceActiveTenantForWorkspace(workspaceId)
      },
      requireActiveCredentialSubject: async (credential) => {
        // An API key or OAuth token acts as its creator, so it stops working the moment the
        // creator is deactivated or their access expires, whatever the route (ADR 0095).
        const member = await workspaceDependencies.workspaceAccess.getActiveMember(
          credential.workspaceId,
          credential.subjectUserId,
        )
        if (!member) {
          throw new PublicApiServiceError(
            403,
            'forbidden',
            'The credential owner is not an active Workspace member.',
          )
        }
      },
      authenticateManagement: authenticateDeveloperManagement,
      workItems: createForwardingClient(() => developerPlatformDependencies.publicWorkItems),
      agentRuns: createForwardingClient(() => developerPlatformDependencies.publicAgentRuns),
      agentTelemetry: createCanonicalPublicAgentTelemetryService(),
      documents: createCanonicalPublicDocumentService(),
      ask: createCanonicalPublicAskService(),
      workItemRelations: createCanonicalPublicRelationService(),
      workItemWebLinks: createCanonicalPublicWebLinkService(),
      planning: createCanonicalPublicPlanningService(),
      attachments: createCanonicalPublicAttachmentService(),
      directory: createCanonicalPublicDirectoryService(),
      openApiDocument: PUBLIC_API_OPENAPI_DOCUMENT,
      get cursorSecret() {
        return getPublicApiCursorSecret()
      },
      queueWebhookDelivery,
      connectorAuthorization: lazyConnectorAuthorization,
      listConfiguredConnectorProviders,
      ...(connectorOAuthWebOrigin ? { connectorOAuthWebOrigin } : {}),
      mapError: mapPublicApiAdapterError,
    }
    routeApp.route('/api', createPublicApiRouter(publicApiDependencies))
  }
}

/**
 * Tells whether a Work Item update failure refuses a connector-driven change for good.
 *
 * @param error - Error thrown while preparing the configured update.
 * @returns True for workflow rule and completion Gate refusals and for configuration validation
 *   errors that are not storage, contention, or rate-limit failures.
 */
function isPermanentConnectorUpdateRefusal(error: unknown): boolean {
  if (error instanceof WorkflowRuleError || error instanceof WorkItemCompletionGateError) return true
  return error instanceof WorkItemConfigurationError &&
    error.status >= 400 && error.status < 500 &&
    error.status !== 408 && error.status !== 409 && error.status !== 429
}
