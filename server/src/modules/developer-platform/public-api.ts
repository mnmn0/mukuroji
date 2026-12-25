import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  parseWorkspaceAskCandidatesRequest,
  type WorkspaceAskCandidatesResponse,
  type ExternalWorkItemLink,
  isWorkItemProgressPercent,
  measureWorkItemImportContentBytes,
  WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH,
  WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES,
  WORK_ITEM_IMPORT_MAX_BYTES,
  WORK_ITEM_SCHEDULE_MAX_DATE_SPAN_DAYS,
  WORK_ITEM_SCHEDULE_MAX_HOLIDAYS,
  WORK_ITEM_SCHEDULE_MIN_YEAR,
  type AgentRun,
  type AgentContext,
  type PublicAgentSettings,
  type PublicWorkItemAcceptanceCriteria,
  type PublicWorkItemActualDates,
  type PublicWorkItemEffort,
  type PublicWorkItemKey,
  type PublicWorkItemHierarchy,
  type CreatePublicSubtaskBatchRequest,
  type CreatePublicWorkItemRelationRequest,
  PUBLIC_SUBTASK_BATCH_LIMIT,
  type PublicSubtaskBatch,
  type PublicSubtaskBatchEntry,
  isPublicWorkItemRelationType,
  type PublicWorkItemRelationList,
  type PublicWorkItemRelationMutation,
  type CreatePublicWorkItemWebLinkRequest,
  type PublicWorkItemWebLinkList,
  type PublicWorkItemWebLinkMutation,
  parseWorkItemWebLinkTitle,
  parseWorkItemWebLinkUrl,
  type PublicWorkItemRelationType,
  type PublicWorkItemCompletionGate,
  type CreatePublicMilestoneRequest,
  type CreatePublicPlanningStatusUpdateRequest,
  type PlanningUpdateTarget,
  type PublicPlanningEntityList,
  type PublicPlanningEntityMutation,
  type PublicPlanningEntityType,
  isPublicPlanningEntityType,
  PUBLIC_PLANNING_ENTITY_TYPES,
  type PublicPlanningStatusUpdateMutation,
  type PublicPlanningStatusUpdatePage,
  type PublicWorkItemPlanning,
  type UpdatePublicMilestoneRequest,
  type UpdatePublicWorkItemPlanningRequest,
  type PublicDocumentContent,
  type PublicWorkItemAttachmentDownload,
  type PublicWorkItemAttachmentList,
  type PublicCredentialOwner,
  type PublicProjectCharter,
  type PublicProjectMemberList,
  type PublicProjectRaidLog,
  type PublicTeamList,
  type PublicWorkItemKeyLookup,
  type PublicWorkItemDocument,
  type CreatePublicDocumentRequest,
  type PublicDocumentSummary,
  type UpdatePublicDocumentRequest,
  PUBLIC_DOCUMENT_CONTENT_MAX_LENGTH,
  PUBLIC_DOCUMENT_PAGE_MAX_LIMIT,
  PUBLIC_DOCUMENT_TITLE_MAX_LENGTH,
  PUBLIC_WORK_ITEM_DOCUMENT_PAGE_MAX_LIMIT,
  type ApiProblem,
  type ApiProblemCode,
  type ApiProblemViolation,
  type ApiScope,
  type CanonicalWorkItem,
  type CompleteConnectorOAuthInput,
  type CompleteConnectorOAuthOutput,
  CONNECTOR_OAUTH_CALLBACK_APP_PATH,
  type ConnectorAuthorizationOutput,
  type ConnectorDefinition,
  type ConnectorInstallation,
  type ConnectorProvider,
  type CreateConnectorInstallationInput,
  type CreateApiKeyInput,
  type CreatePersonalApiKeyInput,
  type CreateOAuthAppInput,
  type CreatePublicWorkItemRequest,
  type CreateWebhookSubscriptionInput,
  type DeveloperPlatformCapabilities,
  type DeveloperPlatformOverview,
  PERSONAL_API_KEY_MAX_LIFETIME_DAYS,
  PERSONAL_API_KEY_SCOPES,
  type PersonalAgentCredentialOverview,
  type PersonalCredentialAdministration,
  type PersonalApiKeyScope,
  type RotatePersonalApiKeyInput,
  type UpdatePersonalCredentialPolicyInput,
  type ImportFieldMapping,
  type ImportDryRunReport,
  type ImportJob,
  type ImportJobProgress,
  type ImportSource,
  type PublicWorkItemTemplateList,
  type PublicWorkItemTypeCatalog,
  type PublicWorkItemTypeChangePreview,
  type PreviewPublicWorkItemTypeChangeRequest,
  type ResolveWorkItemSyncConflictInput,
  type UpdatePublicWorkItemRequest,
  type WorkItemAcceptanceCriterionInput,
  type WorkItemAcceptanceCriterionMark,
  type WorkItemAgentRunQuestionsResponse,
  type UpdateWebhookSubscriptionInput,
  isWebhookEventType,
  type WorkItemSchedule,
  type WorkItemScheduleCalendarPolicy,
  type WorkItemScheduleWeekday,
  type WorkItemSyncConflict,
  type WorkItemTypeChangeResolution,
  type StartAgentRunResponse,
  type ReportAgentRunResponse,
  type ResumeAgentRunResponse,
  type TakeOverAgentRunResponse,
  type TeamIssueCommentResponseItem,
  WORK_ITEM_TITLE_QUERY_MAX_LENGTH,
} from '@mukuroji/contracts'
import { Hono, type Context } from 'hono'
import {
  AgentRunError,
  hashAgentInstanceId,
  readAgentInstanceId,
  readAgentRunId,
  readAgentRunMutationFence,
  readFinishAgentRunRequest,
  readHeartbeatAgentRunRequest,
  readReportAgentRunRequest,
  readStartAgentRunRequest,
  readResumeAgentRunRequest,
  readTakeOverAgentRunRequest,
  splitAgentRunMutationFence,
  type ValidatedAgentRunFence,
  type ValidatedAgentRunFinish,
  type ValidatedAgentRunReport,
  type ValidatedAgentRunStart,
  type ValidatedAgentRunResume,
  type ValidatedAgentRunTakeOver,
} from '../agent-runs'
import type {
  ApiKeyPort,
  AuthenticatedDeveloperCredential,
  ConnectorLifecycleSnapshot,
  ConnectorPort,
  ExternalLinkPort,
  IdempotencyMutationToken,
  IdempotencyPort,
  ImportPort,
  OAuthCredentialPort,
  RateLimitPort,
  WebhookDeliveryPort,
  WebhookSubscriptionPort,
} from './application/ports'
import type { ConnectorLinkedResource } from './connector-sync-runtime'
import { readCredentialPrincipalKey } from './credential-principal'
import { DeveloperPlatformError } from './errors'
import {
  decidePersonalCredentialIssuance,
  type PersonalCredentialEligibility,
  isAllowedPersonalApiKeyExpiry,
  isPersonalApiKeyScope,
} from './domain/personal-credential-policy'
import { assertSafeWebhookUrl, UnsafeWebhookUrlError } from './webhook-delivery'
import { projectPublicWorkItemTypeChangePreview } from './public-work-item-type-projection'
import { resolveTrustedRequestSource } from '../../infrastructure/http/trusted-request-source'
import { isRecord } from '../../infrastructure/runtime/value-guards'

/** Public API が一 credential に許可する1分あたりの既定 request 数です。 */
export const PUBLIC_API_RATE_LIMIT = 120

/** Maximum accepted public API request body size. */
const PUBLIC_API_BODY_MAX_BYTES = 10 * 1024 * 1024

/** OAuth token endpoint が secret を確認できた一 client ID に許可する1分あたりの request 数です。 */
export const OAUTH_TOKEN_CLIENT_RATE_LIMIT = 30

/** OAuth token endpoint が信頼できる一 client IP に許可する1分あたりの request 数です（secret 確認前に数える）。 */
export const OAUTH_TOKEN_IP_RATE_LIMIT = 60

/** Public Work Item page の既定件数です。 */
export const PUBLIC_API_DEFAULT_PAGE_SIZE = 50

/** Public Work Item page の最大件数です。 */
export const PUBLIC_API_MAX_PAGE_SIZE = 100

/** Public Work Item cursor の有効期間（15分）です。 */
export const PUBLIC_API_CURSOR_TTL_SECONDS = 15 * 60

/** Cognito 認証済み developer settings actor です。 */
export type DeveloperManagementPrincipal = {
  /** Actor が所属する Workspace ID です。 */
  workspaceId: string
  /** Active Workspace member ID です。 */
  userId: string
  /** Server-side RBAC から解決した管理 capability です。 */
  capabilities: DeveloperPlatformCapabilities
  /**
   * 自分用 API key を発行できる立場かどうかです。Workspace policy は別途評価します。
   * 省略時は guest と同じく発行できません。
   */
  personalCredentialEligibility?: PersonalCredentialEligibility
}

/** Public mutation を既存 audit/idempotency と関連付ける context です。 */
export type PublicMutationContext = {
  /** Support と audit で照合する request ID です。 */
  requestId: string
  /** Caller が指定した idempotency key です。 */
  idempotencyKey: string
  /** Caller が指定した correlation ID です。 */
  correlationId?: string
}

/** Dry-run と commit の両方で再送・再検証する import source です。 */
export type PublicImportSourceInput = {
  /** Source file format です。 */
  format: 'csv' | 'json'
  /** Error report と再検証に使う UTF-8 source です。 */
  source: ImportSource
  /** Imported Work Item を所有する Team ID です。 */
  teamId: string
  /** Imported Work Item の既定 assigned Project ID です。 */
  assignedProjectId?: string
  /** Source field と Work Item field の mapping です。 */
  mapping: ImportFieldMapping[]
}

/** Public Work Item API と既存 canonical service の境界です。 */
export interface PublicWorkItemService {
  /**
   * Reads canonical comments after checking current Work Item visibility.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item whose discussion is requested.
   * @param continuation - Internal continuation unwrapped from the signed public cursor.
   * @param limit - Maximum number of comments in the page.
   * @param assignedProjectId - Optional Project restriction for authorization and cursor scope.
   * @returns Authorized, non-deleted comments and any remaining internal continuation.
   */
  listComments(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    continuation: string | undefined,
    limit: number,
    assignedProjectId?: string,
  ): Promise<{
    /** Authorized, non-deleted comments in this page. */
    items: TeamIssueCommentResponseItem[]
    /** Whether the canonical discussion has another page. */
    hasMore: boolean
    /** Internal continuation wrapped by the public API's signed cursor. */
    nextContinuation?: string
  }>
  /**
   * Rechecks current write access before replaying a comment receipt.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item whose comment receipt would be replayed.
   * @param assignedProjectId - Optional Project restriction rechecked before replay.
   * @param assigneeUserId - Optional assignee restriction rechecked before replay.
   * @returns A promise that resolves only when the current scope and write checks pass.
   */
  authorizeComment(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    assignedProjectId?: string,
    assigneeUserId?: string,
  ): Promise<void>
  /**
   * Adds an idempotent, authorization-fenced canonical comment and audit event.
   * @param credential - Authenticated developer credential used for current RBAC and author identity.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item receiving the comment.
   * @param body - Validated comment text.
   * @param context - Request, correlation, and idempotency identifiers for this mutation.
   * @param assignedProjectId - Optional Project restriction enforced when persisting the comment.
   * @param assigneeUserId - Optional assignee restriction enforced when persisting the comment.
   * @param agentRunFence - Optional Agent Run fence sent by a coding agent.
   * @returns The created canonical comment response item.
   */
  addComment(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    body: string,
    context: PublicMutationContext,
    assignedProjectId?: string,
    assigneeUserId?: string,
    agentRunFence?: ValidatedAgentRunFence,
  ): Promise<TeamIssueCommentResponseItem>
  /** Credential owner の current RBAC で Work Items を bounded page 取得します。 */
  list(
    credential: AuthenticatedDeveloperCredential,
    filters: Record<string, string | number | undefined>,
    continuation: string | undefined,
    limit: number,
  ): Promise<{
    /** Current store page に含まれる Work Items です。 */
    items: CanonicalWorkItem[]
    /** Store に次 page があるかどうかです。 */
    hasMore: boolean
    /** 次 page の store-bound opaque continuation です。 */
    nextContinuation?: string
  }>
  /** Team + Work Item ID を current RBAC で取得します。 */
  get(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<CanonicalWorkItem>
  /**
   * Reads the acceptance criteria of a Work Item after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The criteria with the Work Item revision they were read at.
   */
  getAcceptanceCriteria(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemAcceptanceCriteria>
  /**
   * Reads the estimate, remaining effort, and recorded progress of a Work Item after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The values with the Work Item revision they were read at.
   */
  getEffort(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemEffort>
  /**
   * Reads the actual start and end dates of a Work Item after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The dates that are recorded, with the Work Item revision they were read at.
   */
  getActualDates(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemActualDates>
  /**
   * Reads the short immutable key of a Work Item after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The key, which is absent on Work Items created before keys existed.
   */
  getKey(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemKey>
  /**
   * Reads the parent, children, and WBS number of a Work Item after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The readable parent and children and the WBS number.
   */
  getHierarchy(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemHierarchy>
  /**
   * Evaluates the Team's completion Gate against a Work Item after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns Every condition the Team evaluates with whether the Work Item meets it.
   */
  getCompletionGate(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemCompletionGate>
  /**
   * Returns active Work Item Types and creation field schemas after current RBAC checks.
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team whose current configuration is requested.
   * @param assignedProjectId - Optional authorized Project used to restrict field metadata.
   * @returns The authorized type catalog with fields projected to the requested Project scope.
   */
  listWorkItemTypes(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    assignedProjectId?: string,
  ): Promise<PublicWorkItemTypeCatalog>
  /**
   * Lists the Work Item templates a Team can create from after current RBAC checks.
   *
   * @param credential - Authenticated developer credential used for current RBAC checks.
   * @param teamId - Team the templates are listed for.
   * @returns Enabled templates for the Team; empty for a principal that cannot read them.
   */
  listWorkItemTemplates(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
  ): Promise<PublicWorkItemTemplateList>
  /**
   * Calculates the impact of a Work Item Type change after current authorization and revision checks.
   *
   * @param credential - Authenticated developer credential that owns the request.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item whose type would change.
   * @param input - Target type, optional Project proposal, and expected revision.
   * @returns Server-calculated field and workflow impact without mutating the Work Item.
   */
  previewTypeChange(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: PreviewPublicWorkItemTypeChangeRequest,
  ): Promise<PublicWorkItemTypeChangePreview>
  /**
   * Work Item 作成 receipt の replay 前に current create RBAC を再評価します。
   *
   * A replay with the stored response also restores the stored Work Item's search document, which
   * the first create may have missed, without creating anything.
   *
   * @param credential - Caller credential.
   * @param input - Create request as sent.
   * @param storedBody - Body of the stored response, on a receipt replay.
   * @param requestId - Request ID of the replayed request, for logs.
   * @returns Nothing once the caller may still create the Work Item.
   */
  authorizeCreate(
    credential: AuthenticatedDeveloperCredential,
    input: CreatePublicWorkItemRequest,
    storedBody?: unknown,
    requestId?: string,
  ): Promise<void>
  /** Current RBAC/configuration validation を通して Work Item を作成します。 */
  create(
    credential: AuthenticatedDeveloperCredential,
    input: CreatePublicWorkItemRequest,
    context: PublicMutationContext,
  ): Promise<CanonicalWorkItem>
  /** Work Item 更新 receipt の replay 前に current source/target RBAC を再評価します。 */
  authorizeUpdate(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: UpdatePublicWorkItemRequest,
  ): Promise<void>
  /**
   * Updates a Work Item through current RBAC, configuration validation, and revision CAS.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Updated Work Item.
   * @param input - Validated patch without Agent Run fence fields.
   * @param context - Request and idempotency identifiers.
   * @param idempotency - Idempotency reservation token.
   * @param agentRunFence - Optional Agent Run fence sent by a coding agent.
   * @returns The updated Work Item.
   */
  update(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: UpdatePublicWorkItemRequest,
    context: PublicMutationContext,
    idempotency?: IdempotencyMutationToken,
    agentRunFence?: ValidatedAgentRunFence,
  ): Promise<CanonicalWorkItem>
  /** Work Item 削除 receipt の replay 前に current delete RBAC を再評価します。 */
  authorizeDelete(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<void>
  /** Current RBAC/CAS を通して Work Item を削除します。 */
  delete(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    expectedRevision: number,
    context: PublicMutationContext,
    idempotency?: IdempotencyMutationToken,
  ): Promise<CanonicalWorkItem>
  /** External link 操作前に Work Item の current RBAC を再評価します。 */
  authorizeExternalLink(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    write: boolean,
  ): Promise<void>
  /** Webhook selector に含める全 Team の current viewer access を検証します。 */
  authorizeWebhookTeams(
    principal: DeveloperManagementPrincipal,
    teamIds: readonly string[],
  ): Promise<void>
  /** Import source/job を永続化せずに mapping/permission validation します。 */
  dryRunImport(
    principal: DeveloperManagementPrincipal,
    input: PublicImportSourceInput,
  ): Promise<ImportDryRunReport>
  /** Optional dry-run metadata と current permissions を確認して durable import を stage します。 */
  commitImport(
    principal: DeveloperManagementPrincipal,
    dryRunJobId: string | undefined,
    input: PublicImportSourceInput,
    context: PublicMutationContext,
  ): Promise<ImportJob>
  /** Import record の creator と Team access を current RBAC で検証します。 */
  authorizeImportJob(
    principal: DeveloperManagementPrincipal,
    job: ImportJob,
    write: boolean,
  ): Promise<void>
  /**
   * Reads how many rows and links an authorized import job has processed.
   *
   * @param principal - Caller that already passed the job's authorization.
   * @param job - Import job.
   * @returns The job's progress.
   */
  getImportProgress(
    principal: DeveloperManagementPrincipal,
    job: ImportJob,
  ): Promise<ImportJobProgress>
  /** Worker と協調して未完了 import を cancel し、cancelled retry は成功扱いにします。 */
  cancelImport(
    principal: DeveloperManagementPrincipal,
    job: ImportJob,
    context: PublicMutationContext,
  ): Promise<ImportJob>
  /** Permission-filtered Work Items を bounded export page で返します。 */
  export(
    principal: DeveloperManagementPrincipal,
    format: 'csv' | 'json',
    continuation: string | undefined,
    limit: number,
    includeStructure?: boolean,
    filters?: PublicWorkItemExportFilters,
  ): Promise<{
    /** Export page に含まれる Work Items です。 */
    items: CanonicalWorkItem[]
    /** Export に次 page があるかどうかです。 */
    hasMore: boolean
    /** 次 page の store-bound opaque continuation です。 */
    nextContinuation?: string
  }>
}

/** Optional filters that narrow a Work Item export to one Team, Project, or field value. */
export type PublicWorkItemExportFilters = {
  /** Only Work Items owned by this Team. */
  teamId?: string
  /** Only Work Items assigned to this Project. */
  assignedProjectId?: string
  /** Only Work Items with this assignee. */
  assigneeUserId?: string
  /** Only Work Items in this workflow status. */
  workflowStatusId?: string
  /** Only Work Items of this Work Item Type. */
  workItemTypeId?: string
  /** Only Work Items updated after this timestamp. */
  updatedAfter?: string
}

/** Filters for listing a Team's Agent Runs. */
export type PublicAgentRunListFilters = {
  /** Lifecycle state to list. */
  state: 'active' | 'finished'
  /** Hash of the instance ID the caller sent, restricting the list to that instance. */
  instanceIdHash?: string
  /** Responsible member restriction. */
  assigneeUserId?: string
  /** Work Item whose claimed run is read strongly instead of from the eventually consistent index. */
  workItemId?: string
}

/**
 * Read-only access to Documents linked to Work Items, for coding agents. Every read evaluates the
 * credential owner's current Work Item, Project, and Document permissions.
 */
/**
 * Read-only directory port for the credential owner, Teams, Projects, Project members, and Work
 * Item keys. Every call evaluates the credential owner's current permissions.
 */
export interface PublicDirectoryService {
  /**
   * Reads the credential owner.
   * @param credential - Authenticated developer credential.
   * @returns The owner's Workspace, member ID, name, and email.
   */
  getCredentialOwner(credential: AuthenticatedDeveloperCredential): Promise<PublicCredentialOwner>
  /**
   * Lists the Teams and the Projects in them that the credential owner can view.
   * @param credential - Authenticated developer credential.
   * @param locale - Locale of the Team and Project names.
   * @returns Readable Teams in directory order.
   */
  listTeams(credential: AuthenticatedDeveloperCredential, locale: 'ja' | 'en'): Promise<PublicTeamList>
  /**
   * Lists the active members of a Project, when the owner has member access to it.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @returns Active Project members with their roles.
   */
  listProjectMembers(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    projectId: string,
  ): Promise<PublicProjectMemberList>
  /**
   * Lists the risks, issues, and change requests of a Project, when the owner can view it.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @returns Every log entry, newest first, with its severity.
   */
  listProjectRaidLog(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    projectId: string,
  ): Promise<PublicProjectRaidLog>
  /**
   * Reads the charter and lifecycle state of a Project, when the owner can view it.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @returns The charter the Web charter panel shows, with people referenced by member ID.
   */
  getProjectCharter(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    projectId: string,
  ): Promise<PublicProjectCharter>
  /**
   * Resolves a Work Item key to the Work Item it names; answers 404 alike for every key that names
   * no Work Item the owner can read.
   * @param credential - Authenticated developer credential.
   * @param key - Key text such as `ABC-123`.
   * @returns The key's Team and Work Item.
   */
  lookupWorkItemKey(credential: AuthenticatedDeveloperCredential, key: string): Promise<PublicWorkItemKeyLookup>
}

/** Request facts a download records in the audit log. */
export type PublicReadAuditRequest = {
  /** Request ID that support and the audit log match on. */
  requestId: string
  /** Caller's correlation ID, when it sent one. */
  correlationId?: string
}

/** Read-only access to the files attached to Work Items, for the credential owner. */
export interface PublicAttachmentService {
  /**
   * Lists the files attached to a Work Item that the credential owner can view and whose current
   * version passed the malware scan.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns Downloadable attachments.
   */
  listWorkItemAttachments(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemAttachmentList>
  /**
   * Issues a short-lived download URL for the current version of a Work Item attachment and
   * records the download in the audit log.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item the file is attached to.
   * @param fileId - File ID.
   * @param request - Request facts for the audit log.
   * @returns The download URL and its expiry.
   */
  createWorkItemAttachmentDownload(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    fileId: string,
    request: PublicReadAuditRequest,
  ): Promise<PublicWorkItemAttachmentDownload>
}

/**
 * Work Item relation adapter of the Public API. Every call re-checks the credential owner's current
 * Team and Project permissions, as the signed-in relation routes do.
 */
export interface PublicWorkItemRelationService {
  /**
   * Lists the relations of a Work Item, except children, whose other Work Item the owner can read.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The readable relations.
   */
  listRelations(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemRelationList>
  /**
   * Checks that the owner may change relations of both Work Items, without changing anything.
   * An idempotent replay calls it before returning the stored response.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns both Work Items.
   * @param workItemId - Work Item named in the path.
   * @param targetWorkItemId - Other Work Item.
   */
  authorizeRelationChange(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    targetWorkItemId: string,
  ): Promise<void>
  /**
   * Links two Work Items of one Team, checking the parent's allowed child Types for a parent link.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns both Work Items.
   * @param workItemId - Work Item named in the path.
   * @param input - Relation type from that Work Item's point of view and the other Work Item.
   * @param context - Request, correlation, and idempotency identifiers for the audit events.
   * @param idempotency - Replay receipt committed with the relation, when the request carries one.
   * @returns The created relation.
   */
  createRelation(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: CreatePublicWorkItemRelationRequest,
    context: PublicMutationContext,
    idempotency?: IdempotencyMutationToken,
  ): Promise<PublicWorkItemRelationMutation>
  /**
   * Removes a relation between two Work Items of one Team.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns both Work Items.
   * @param workItemId - Work Item named in the path.
   * @param targetWorkItemId - Other Work Item.
   * @param type - Relation type from the named Work Item's point of view.
   * @param context - Request, correlation, and idempotency identifiers for the audit events.
   * @param idempotency - Replay receipt committed with the deletion, when the request carries one.
   * @returns The removed relation.
   */
  deleteRelation(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    targetWorkItemId: string,
    type: PublicWorkItemRelationType,
    context: PublicMutationContext,
    idempotency?: IdempotencyMutationToken,
  ): Promise<PublicWorkItemRelationMutation>
}

/** Public API adapter of the web links (URLs) attached to Work Items (ADR 0109). */
export interface PublicWorkItemWebLinkService {
  /**
   * Lists the links of a Work Item the credential owner can view.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The links, oldest first.
   */
  listWebLinks(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemWebLinkList>
  /**
   * Checks that the owner may change the links of a Work Item, without changing anything. An
   * idempotent replay calls it before returning the stored response.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   */
  authorizeWebLinkChange(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<void>
  /**
   * Adds a link to a Work Item.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @param input - Validated URL and title.
   * @param context - Request, correlation, and idempotency identifiers for the audit event.
   * @param idempotency - Replay receipt committed with the link, when the request carries one.
   * @returns The added link.
   */
  createWebLink(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: CreatePublicWorkItemWebLinkRequest,
    context: PublicMutationContext,
    idempotency?: IdempotencyMutationToken,
  ): Promise<PublicWorkItemWebLinkMutation>
  /**
   * Removes a link from a Work Item.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @param linkId - Link to remove.
   * @param context - Request, correlation, and idempotency identifiers for the audit event.
   * @param idempotency - Replay receipt committed with the removal, when the request carries one.
   * @returns The removed link.
   */
  deleteWebLink(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    linkId: string,
    context: PublicMutationContext,
    idempotency?: IdempotencyMutationToken,
  ): Promise<PublicWorkItemWebLinkMutation>
}

/**
 * Planning adapter of the Public API: Milestones, Cycles, a Work Item's Cycle and Milestone, and
 * health updates. Every call re-checks the credential owner's current permissions, as the
 * signed-in Planning routes do (ADR 0107).
 */
export interface PublicPlanningService {
  /**
   * Lists the unarchived Planning entities of one type that the owner can read.
   * @param credential - Authenticated developer credential.
   * @param type - Entity type to list.
   * @param scope - Optional Team, or Team and Project, the entities must be scoped to.
   * @returns The entities and the Planning revision read.
   */
  listEntities(
    credential: AuthenticatedDeveloperCredential,
    type: PublicPlanningEntityType,
    scope: { teamId?: string, projectId?: string },
  ): Promise<PublicPlanningEntityList>
  /**
   * Checks that the owner may create a Milestone in the requested scope; replays call it, and
   * also check that the owner can still see the Milestone the stored response names.
   * @param credential - Authenticated developer credential.
   * @param input - Creation request.
   * @param storedBody - Stored response body of a replay.
   */
  authorizeMilestoneCreate(
    credential: AuthenticatedDeveloperCredential,
    input: CreatePublicMilestoneRequest,
    storedBody?: unknown,
  ): Promise<void>
  /**
   * Creates a Milestone whose ID derives from the idempotency key.
   * @param credential - Authenticated developer credential.
   * @param input - Creation request.
   * @param context - Request, correlation, and idempotency identifiers.
   * @returns The created Milestone.
   */
  createMilestone(
    credential: AuthenticatedDeveloperCredential,
    input: CreatePublicMilestoneRequest,
    context: PublicMutationContext,
  ): Promise<PublicPlanningEntityMutation>
  /**
   * Checks that the owner may change a Milestone; replays call it.
   * @param credential - Authenticated developer credential.
   * @param milestoneId - Milestone ID.
   */
  authorizeMilestoneUpdate(credential: AuthenticatedDeveloperCredential, milestoneId: string): Promise<void>
  /**
   * Changes the fields of a Milestone that the request names.
   * @param credential - Authenticated developer credential.
   * @param milestoneId - Milestone ID.
   * @param input - Changed fields.
   * @param context - Request, correlation, and idempotency identifiers.
   * @param idempotency - Reservation whose receipt commits with the change, so a retry after a
   *   lost response replays it instead of applying the patch again.
   * @returns The updated Milestone.
   */
  updateMilestone(
    credential: AuthenticatedDeveloperCredential,
    milestoneId: string,
    input: UpdatePublicMilestoneRequest,
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ): Promise<PublicPlanningEntityMutation>
  /**
   * Reads the Cycle, Milestone, and Goals a Work Item is linked to.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team of the Work Item.
   * @param workItemId - Work Item ID.
   * @returns The Planning link.
   */
  getWorkItemPlanning(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
  ): Promise<PublicWorkItemPlanning>
  /**
   * Checks that the owner may change a Work Item's Planning link; replays call it, and also check
   * that the owner can still see each Cycle, Milestone, and Goal the stored response names.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team of the Work Item.
   * @param workItemId - Work Item ID.
   * @param storedBody - Stored response body of a replay.
   */
  authorizeWorkItemPlanningChange(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    storedBody?: unknown,
  ): Promise<void>
  /**
   * Puts a Work Item in a Cycle or Milestone, or takes it out, keeping the rest of its link.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team of the Work Item.
   * @param workItemId - Work Item ID.
   * @param input - Cycle and Milestone changes.
   * @param idempotency - Reservation whose receipt commits with the link change, so a retry after a
   *   lost response replays it instead of writing the link again.
   * @returns The Planning link after the write.
   */
  updateWorkItemPlanning(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: UpdatePublicWorkItemPlanningRequest,
    idempotency: IdempotencyMutationToken,
  ): Promise<PublicWorkItemPlanning>
  /**
   * Lists one page of a target's health updates, newest first.
   * @param credential - Authenticated developer credential.
   * @param target - Project, Team, or Initiative.
   * @param limit - Page size.
   * @param cursor - Cursor of the previous page.
   * @returns The page.
   */
  listStatusUpdates(
    credential: AuthenticatedDeveloperCredential,
    target: PlanningUpdateTarget,
    limit: number | undefined,
    cursor: string | undefined,
  ): Promise<PublicPlanningStatusUpdatePage>
  /**
   * Checks, before a keyed publish replays, that the owner may still publish for the target and
   * read the scope the stored update captured.
   * @param credential - Authenticated developer credential.
   * @param target - Project, Team, or Initiative.
   * @param storedBody - Response body the earlier publish stored with its key.
   */
  authorizeStatusUpdateReplay(
    credential: AuthenticatedDeveloperCredential,
    target: PlanningUpdateTarget,
    storedBody: unknown,
  ): Promise<void>
  /**
   * Publishes an immutable health update whose ID derives from the idempotency key.
   * @param credential - Authenticated developer credential.
   * @param input - Health update.
   * @param context - Request, correlation, and idempotency identifiers.
   * @returns The published update.
   */
  publishStatusUpdate(
    credential: AuthenticatedDeveloperCredential,
    input: CreatePublicPlanningStatusUpdateRequest,
    context: PublicMutationContext,
  ): Promise<PublicPlanningStatusUpdateMutation>
}

/** Finds the sources a question may be answered from, as the credential owner (ADR 0124). */
export interface PublicAskService {
  /**
   * Finds the sources the credential owner can read that may answer a question. No AI provider
   * is called; the calling agent writes the answer itself.
   *
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param question - Validated question.
   * @returns Candidates, best first.
   */
  findCandidates(
    credential: AuthenticatedDeveloperCredential,
    question: string,
  ): Promise<WorkspaceAskCandidatesResponse>
}

export interface PublicDocumentService {
  /**
   * Lists one page of Documents linked to a Work Item that the credential owner can view.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item ID.
   * @param continuation - Internal continuation from the previous page.
   * @param limit - Maximum number of relations evaluated in this page.
   * @returns Visible linked Documents and any remaining internal continuation.
   */
  listWorkItemDocuments(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    continuation: string | undefined,
    limit: number,
  ): Promise<{
    /** Visible linked Documents in this page. */
    items: PublicWorkItemDocument[]
    /** Whether another page exists. */
    hasMore: boolean
    /** Internal continuation wrapped by the public API's signed cursor. */
    nextContinuation?: string
  }>
  /**
   * Reads one Document linked to a Work Item, when the credential owner can view both, and renders
   * it as Markdown.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item the Document must link.
   * @param documentId - Document ID.
   * @returns The Document content.
   */
  getWorkItemDocument(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    documentId: string,
  ): Promise<PublicDocumentContent>
  /**
   * Lists one page of the Workspace's Documents that the credential owner can view.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param filters - Optional Project and folder restrictions.
   * @param continuation - Internal continuation from the previous page.
   * @param limit - Maximum number of Documents evaluated in this page.
   * @returns Visible Documents and any remaining internal continuation.
   */
  listDocuments(
    credential: AuthenticatedDeveloperCredential,
    filters: {
      /** Only Documents of this Project; omitted lists every scope. */
      projectId?: string
      /** Only Documents directly in this folder. */
      parentId?: string
    },
    continuation: string | undefined,
    limit: number,
  ): Promise<{
    /** Visible Documents in this page. */
    items: PublicDocumentSummary[]
    /** Whether another page exists. */
    hasMore: boolean
    /** Internal continuation wrapped by the public API's signed cursor. */
    nextContinuation?: string
  }>
  /**
   * Reads a page or template the credential owner can view and renders it as Markdown.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param documentId - Document ID.
   * @returns The Document content.
   */
  getDocument(credential: AuthenticatedDeveloperCredential, documentId: string): Promise<PublicDocumentContent>
  /**
   * Checks that the credential owner may still write Documents, so a replayed write is not
   * returned to an owner who lost the permission.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @returns A promise that resolves when the owner may write Documents.
   */
  authorizeDocumentWrite(credential: AuthenticatedDeveloperCredential): Promise<void>
  /**
   * Creates a page from Markdown as the credential owner, optionally linked to a Work Item.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param input - Title, Markdown body, destination, and Work Item link.
   * @param context - Request, correlation, and idempotency identifiers for the audit events.
   * @returns Summary of the created page; its body is read with `getDocument`.
   */
  createDocument(
    credential: AuthenticatedDeveloperCredential,
    input: CreatePublicDocumentRequest,
    context: PublicMutationContext,
  ): Promise<PublicDocumentSummary>
  /**
   * Changes the title or replaces the Markdown body of a page or template as the credential owner.
   * @param credential - Authenticated developer credential whose owner's permissions are evaluated.
   * @param documentId - Document ID.
   * @param input - Expected revision and the new title or body.
   * @param context - Request, correlation, and idempotency identifiers for the audit events.
   * @returns Summary of the changed Document; its body is read with `getDocument`.
   */
  updateDocument(
    credential: AuthenticatedDeveloperCredential,
    documentId: string,
    input: UpdatePublicDocumentRequest,
    context: PublicMutationContext,
  ): Promise<PublicDocumentSummary>
}

/** Result of one accepted OTLP logs export. */
export type PublicAgentTelemetryIngestResult = {
  /** Usage records the export carried that the receiver refused. */
  rejectedRecords: number
  /** Whether the same export had already been added, as after an exporter retry. */
  duplicate: boolean
  /**
   * Why the accepted export will not show on any Agent Run, such as records of an unread format or
   * events without an agent instance. Sent as an OTLP partial success warning; omitted when none.
   */
  warning?: string
}

/** IDs that tie a telemetry export's logs to its request. */
export type PublicAgentTelemetryRequestContext = {
  /** Request ID the API assigned. */
  requestId?: string
  /** Correlation ID the caller sent. */
  correlationId?: string
}

/** Receiver of coding agent OpenTelemetry usage, attributed to the credential owner. */
export interface PublicAgentTelemetryService {
  /**
   * Adds the model request usage of one OTLP/HTTP JSON logs export to the credential owner's totals.
   * @param credential - Authenticated developer credential.
   * @param body - Parsed `ExportLogsServiceRequest`.
   * @param context - Request and correlation IDs, logged with a failed analytics write.
   * @returns How many usage records were refused and whether the export was a retry.
   */
  ingestLogs(
    credential: AuthenticatedDeveloperCredential,
    body: unknown,
    context?: PublicAgentTelemetryRequestContext,
  ): Promise<PublicAgentTelemetryIngestResult>
}

/** Public Agent Run API and the canonical Work Item and run persistence behind it. */
export interface PublicAgentRunService {
  /**
   * Revalidates start permissions before replaying a start receipt.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Claimed Work Item.
   * @returns A promise that resolves when the caller may still start runs on the Work Item.
   */
  authorizeStart(credential: AuthenticatedDeveloperCredential, teamId: string, workItemId: string): Promise<void>
  /**
   * Claims a Work Item and moves it to a started status in one transaction.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Claimed Work Item.
   * @param input - Validated start input.
   * @param context - Request and idempotency identifiers.
   * @param idempotency - Idempotency reservation token.
   * @returns The new run and the started Work Item.
   */
  start(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    input: ValidatedAgentRunStart,
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ): Promise<StartAgentRunResponse>
  /**
   * Lists a Work Item's runs, newest first.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item.
   * @param continuation - Internal continuation from the signed cursor.
   * @param limit - Page size.
   * @returns One page of runs.
   */
  listWorkItemRuns(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    continuation: string | undefined,
    limit: number,
  ): Promise<PublicAgentRunPage>
  /**
   * Lists a Work Item's `blocker` and `handoff` reports with the answers people recorded, newest first.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item.
   * @param continuation - Internal continuation from the signed cursor.
   * @param limit - Most questions to return.
   * @returns One page of questions; a page can be empty and still continue.
   */
  listWorkItemQuestions?(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    continuation: string | undefined,
    limit: number,
  ): Promise<Omit<WorkItemAgentRunQuestionsResponse, 'nextCursor'> & {
    /** Internal continuation wrapped by the public API's signed cursor. */
    nextContinuation?: string
  }>
  /**
   * Lists a Team's runs the caller can see.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param filters - State, instance, and assignee filters.
   * @param continuation - Internal continuation from the signed cursor.
   * @param limit - Page size.
   * @returns One page of runs; a page can be empty and still continue.
   */
  list(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    filters: PublicAgentRunListFilters,
    continuation: string | undefined,
    limit: number,
  ): Promise<PublicAgentRunPage>
  /**
   * Reads one run the caller can see.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @returns The run.
   */
  get(credential: AuthenticatedDeveloperCredential, teamId: string, runId: string): Promise<AgentRun>
  /**
   * Extends the lease of the caller's own active run.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @param instanceIdHash - Hash of the instance ID that started the run.
   * @returns The run with its extended lease.
   */
  heartbeat(credential: AuthenticatedDeveloperCredential, teamId: string, runId: string, instanceIdHash: string): Promise<AgentRun>
  /**
   * Revalidates finish permissions before replaying a finish receipt.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @param instanceIdHash - Hash of the instance ID that started the run.
   * @returns A promise that resolves when the caller still owns the run.
   */
  authorizeFinish(credential: AuthenticatedDeveloperCredential, teamId: string, runId: string, instanceIdHash: string): Promise<void>
  /**
   * Closes the caller's own active run.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @param request - Finish reason and the hash of the instance ID that started the run.
   * @param context - Request and idempotency identifiers.
   * @param idempotency - Idempotency reservation token.
   * @returns The finished run.
   */
  finish(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    runId: string,
    request: ValidatedAgentRunFinish,
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ): Promise<AgentRun>
  /**
   * Revalidates report permissions before replaying a report receipt. While the run is still active,
   * it also reruns the bounded AI cost limit check that follows a report (ADR 0149), so a mark the first
   * check could not place is placed on replay; that check never fails the replay.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @param instanceIdHash - Hash of the instance ID that started the run.
   * @param assignedProjectId - Project the caller restricts the run's Work Item to, when it sent one.
   * @param correlationId - Correlation ID of the replayed request, logged with the cost check's warnings.
   * @returns A promise that resolves when the caller still owns the run.
   */
  authorizeReport(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    runId: string,
    instanceIdHash: string,
    assignedProjectId?: string,
    correlationId?: string,
  ): Promise<void>
  /**
   * Saves a structured report and its comment for the caller's own active run.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @param request - Validated report and the hash of the instance ID that started the run.
   * @param context - Request and idempotency identifiers.
   * @param idempotency - Idempotency reservation token.
   * @param assignedProjectId - Project the caller restricts the run's Work Item to, when it sent one.
   * @returns The report, its comment, and the run with its renewed lease.
   */
  report(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    runId: string,
    request: ValidatedAgentRunReport,
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
    assignedProjectId?: string,
  ): Promise<ReportAgentRunResponse>
  /**
   * Revalidates take over permissions before replaying a take over receipt.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item of the stalled run.
   * @returns A promise that resolves when the caller may still act on the Work Item.
   */
  authorizeTakeOver(credential: AuthenticatedDeveloperCredential, teamId: string, workItemId: string): Promise<void>
  /**
   * Supersedes a stalled run of another instance of the same assignee and starts a run for the caller.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item of the stalled run.
   * @param runId - Stalled run to supersede.
   * @param request - Runtime, agent name, and instance hash of the caller.
   * @param context - Request and idempotency identifiers.
   * @param idempotency - Idempotency reservation token.
   * @returns The caller's new run and the superseded run.
   */
  takeOver(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    runId: string,
    request: ValidatedAgentRunTakeOver,
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ): Promise<TakeOverAgentRunResponse>
  /**
   * Revalidates resume permissions before replaying a resume receipt.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item being resumed.
   * @returns A promise that resolves when the caller may still act on the Work Item.
   */
  authorizeResume(credential: AuthenticatedDeveloperCredential, teamId: string, workItemId: string): Promise<void>
  /**
   * Starts a new run of the assignee on a started Work Item that no run claims, linked to its newest earlier run.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team that owns the Work Item.
   * @param workItemId - Work Item being resumed.
   * @param request - Revision read by the caller, and its runtime, agent name, and instance hash.
   * @param context - Request and idempotency identifiers.
   * @param idempotency - Idempotency reservation token.
   * @returns The new run and the earlier run it resumes.
   */
  resume(
    credential: AuthenticatedDeveloperCredential,
    teamId: string,
    workItemId: string,
    request: ValidatedAgentRunResume,
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ): Promise<ResumeAgentRunResponse>
  /**
   * Reads the Team Agent settings that govern runs.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @returns Current settings or the defaults.
   */
  getSettings(credential: AuthenticatedDeveloperCredential, teamId: string): Promise<PublicAgentSettings>
  /**
   * Reads the Ready statuses and agent briefs of a Team.
   * @param credential - Authenticated developer credential.
   * @param teamId - Team ID.
   * @param correlationId - Correlation ID of the request, logged with a warning about the cost-limited
   * Work Item list.
   * @returns Current values or the defaults, with only Project briefs the caller can view.
   */
  getContext(credential: AuthenticatedDeveloperCredential, teamId: string, correlationId?: string): Promise<AgentContext>
}

/** One page of runs from the Agent Run service. */
export type PublicAgentRunPage = {
  /** Runs in service order. */
  items: AgentRun[]
  /** Whether another page exists. */
  hasMore: boolean
  /** Internal continuation wrapped in the signed public cursor. */
  nextContinuation?: string
}

/** Provider OAuth と sync-conflict recovery を実装する optional connector 境界です。 */
export interface ConnectorAuthorizationService {
  /** Secret を返さず provider authorization flow を開始します。 */
  begin(
    principal: DeveloperManagementPrincipal,
    input: CreateConnectorInstallationInput,
    operationId?: string,
  ): Promise<ConnectorAuthorizationOutput>
  /**
   * Signed single-use state と authorization code を検証し、flow を開始した user として
   * OAuth callback を完了します。
   */
  completeCallback(
    input: {
      /** Provider が発行した authorization code です。 */
      code: string
      /** Authorization 開始時に作成した signed state です。 */
      state: string
    },
    actor: DeveloperManagementPrincipal,
  ): Promise<{
    /** 作成または復旧した secret-free installation です。 */
    installation: ConnectorInstallation
    /** 検証済み application-relative return URL です。 */
    returnUrl: string
  }>
  /** Provider denial 時も flow 開始者の signed state を consume し、検証済み return URL を返します。 */
  abortCallback(
    input: {
      /** Authorization 開始時に作成した signed state です。 */
      state: string
    },
    actor: DeveloperManagementPrincipal,
  ): Promise<{
    /** 検証済み application-relative return URL です。 */
    returnUrl: string
  }>
  /** 既存 installation の provider 再認証 flow を開始します。 */
  reauthorize(
    principal: DeveloperManagementPrincipal,
    installationId: string,
    operationId?: string,
  ): Promise<ConnectorAuthorizationOutput>
  /** Provider credential を revoke し、local secret を削除可能な状態にします。 */
  disconnect(
    principal: DeveloperManagementPrincipal,
    installationId: string,
  ): Promise<ConnectorLifecycleSnapshot>
  /** Provider adapter が永続化した sync conflict page を返します。 */
  listConflicts(
    principal: DeveloperManagementPrincipal,
    input: {
      /** Optional conflict status filter です。 */
      status?: 'open' | 'resolved' | 'ignored'
      /** Provider 固有値を露出しない opaque cursor です。 */
      cursor?: string
      /** Page の最大件数です。 */
      limit: number
    },
  ): Promise<{
    /** Current Workspace が参照できる conflict です。 */
    items: WorkItemSyncConflict[]
    /** 次 page があるかどうかです。 */
    hasMore: boolean
    /** 次 page の opaque cursor です。 */
    nextCursor?: string
  }>
  /** Current RBAC で conflict を解決し、redact 済み resource を返します。 */
  resolveConflict(
    principal: DeveloperManagementPrincipal,
    conflictId: string,
    input: ResolveWorkItemSyncConflictInput,
  ): Promise<WorkItemSyncConflict>
  /**
   * Creates the provider resource of a new link, such as the calendar event of a Work Item
   * (ADR 0089). Retrying the same operation ID returns the same resource.
   */
  createLinkedResource?(input: {
    /** Workspace of the installation. */
    workspaceId: string
    /** Installation that owns the resource. */
    installationId: string
    /** Team of the Work Item. */
    teamId: string
    /** Work Item. */
    workItemId: string
    /** Resource type to create. */
    resourceType: 'calendar-event'
    /** Stable operation ID derived from the request's idempotency key. */
    operationId: string
  }): Promise<{
    /** Provider resource ID. */
    externalId: string
    /** Provider URL of the resource. */
    externalUrl: string
    /** First synchronized state, passed back to `initializeLinkedResourceSync`. */
    baseline?: ConnectorLinkedResource
  }>
  /**
   * Records the first synchronized state of a link whose resource `createLinkedResource` just
   * created, so the first poll compares against the Work Item the resource was created from.
   */
  initializeLinkedResourceSync?(input: {
    /** Workspace of the link. */
    workspaceId: string
    /** Created link. */
    link: ExternalWorkItemLink
    /** `baseline` returned by `createLinkedResource`. */
    baseline: ConnectorLinkedResource
  }): Promise<void>
}

/** External ports and request-bound services required by the management and public API router. */
export type PublicApiDependencies = {
  /** API key lifecycle and authentication port. */
  apiKeys: ApiKeyPort
  /** OAuth application and token credential port. */
  oauthCredentials: OAuthCredentialPort
  /** Webhook subscription lifecycle port. */
  webhookSubscriptions: WebhookSubscriptionPort
  /** Webhook delivery persistence port. */
  webhookDeliveries: WebhookDeliveryPort
  /** Connector installation and credential lifecycle port. */
  connectors: ConnectorPort
  /** External Work Item link lifecycle port. */
  externalLinks: ExternalLinkPort
  /** Import job metadata port. */
  imports: ImportPort
  /** Idempotency reservation and replay port. */
  idempotency: IdempotencyPort
  /** Credential-scoped rate-limit port. */
  rateLimits: RateLimitPort
  /** Rejects public access to a closing or closed Workspace. */
  enforceActiveWorkspace(workspaceId: string): Promise<void>
  /**
   * Rejects a credential whose owner is no longer an active Workspace member, for example a
   * deactivated member or one whose access expired (ADR 0095). Every route checks it before its
   * own authorization; omitted only by tests that do not exercise membership.
   */
  requireActiveCredentialSubject?(credential: AuthenticatedDeveloperCredential): Promise<void>
  /** Cognito bearer token と request metadata を current Workspace principal へ解決します。 */
  authenticateManagement(
    authorization: string,
    context: Context,
  ): Promise<DeveloperManagementPrincipal>
  /** Canonical Work Item/RBAC adapter です。 */
  workItems: PublicWorkItemService
  /** Agent Run adapter; Agent Run routes report unavailable when it is not configured. */
  agentRuns?: PublicAgentRunService
  /** Agent telemetry receiver; telemetry routes report unavailable when it is not configured. */
  agentTelemetry?: PublicAgentTelemetryService
  /** Read-only Document adapter; Document routes report unavailable when it is not configured. */
  documents?: PublicDocumentService
  /** Question source search; the route reports unavailable when it is not configured. */
  ask?: PublicAskService
  /** Work Item relation adapter; relation routes report unavailable when it is not configured. */
  workItemRelations?: PublicWorkItemRelationService
  /** Web link adapter; web link routes report unavailable when it is not configured. */
  workItemWebLinks?: PublicWorkItemWebLinkService
  /** Planning adapter; Planning routes report unavailable when it is not configured. */
  planning?: PublicPlanningService
  /** Read-only attachment adapter; attachment routes report unavailable when it is not configured. */
  attachments?: PublicAttachmentService
  /** Read-only directory adapter; directory routes report unavailable when it is not configured. */
  directory?: PublicDirectoryService
  /** Public OpenAPI 3.1 document です。 */
  openApiDocument: Record<string, unknown>
  /** Scope-bound cursor を署名する secret です。 */
  cursorSecret: string
  /** Webhook delivery/replay を queue へ送る production adapter です。 */
  queueWebhookDelivery?(workspaceId: string, deliveryId: string): Promise<void>
  /** Connector OAuth と sync-conflict recovery の optional provider adapter です。 */
  connectorAuthorization?: ConnectorAuthorizationService
  /**
   * Lists the providers configured in this runtime. The connector catalog shows only these
   * providers, and shows none when this dependency is omitted.
   */
  listConfiguredConnectorProviders?(): Promise<readonly ConnectorProvider[]>
  /**
   * Provider redirect URI が Web app と別の API origin を指す場合に、OAuth callback を引き渡す
   * Web app の origin です。省略時は callback と同じ origin の Web app へ引き渡します。
   */
  connectorOAuthWebOrigin?: string
  /** Existing domain error を stable public error へ変換します。 */
  mapError?(error: unknown): PublicApiServiceError | undefined
  /** Test で request ID を固定する generator です。 */
  createRequestId?: () => string
  /** Cursor expiry と rate-limit header の計算に使う clock です。 */
  now?: () => Date
}

const connectorCatalog = [
  {
    provider: 'github',
    category: 'source-control',
    name: 'GitHub',
    capabilities: ['issues', 'pull-requests', 'commits'],
  },
  {
    provider: 'gitlab',
    category: 'source-control',
    name: 'GitLab',
    capabilities: ['issues', 'merge-requests', 'commits'],
  },
  {
    provider: 'slack',
    category: 'chat',
    name: 'Slack',
    capabilities: ['messages', 'notifications'],
  },
  {
    provider: 'microsoft-teams',
    category: 'chat',
    name: 'Microsoft Teams',
    capabilities: ['messages', 'notifications'],
  },
  {
    provider: 'gmail',
    category: 'email',
    name: 'Gmail',
    capabilities: ['messages'],
  },
  {
    provider: 'outlook',
    category: 'email',
    name: 'Outlook',
    capabilities: ['messages'],
  },
  {
    provider: 'google-calendar',
    category: 'calendar',
    name: 'Google Calendar',
    capabilities: ['events'],
  },
  {
    provider: 'outlook-calendar',
    category: 'calendar',
    name: 'Outlook Calendar',
    capabilities: ['events'],
  },
  {
    provider: 'google-drive',
    category: 'cloud-storage',
    name: 'Google Drive',
    capabilities: ['files'],
  },
  {
    provider: 'onedrive',
    category: 'cloud-storage',
    name: 'OneDrive',
    capabilities: ['files'],
  },
  {
    provider: 'dropbox',
    category: 'cloud-storage',
    name: 'Dropbox',
    capabilities: ['files'],
  },
] as const satisfies readonly ConnectorDefinition[]

/** Public API adapter が投げる stable HTTP error です。 */
export class PublicApiServiceError extends Error {
  /** HTTP status です。 */
  readonly status: number
  /** RFC problem code です。 */
  readonly code: ApiProblemCode
  /** Client が安全に retry できる可能性です。 */
  readonly retryable: boolean
  /** Field-level or reason-level details returned as `errors`. */
  readonly violations?: readonly ApiProblemViolation[]

  /**
   * Stable public error を作成します。
   * @param status - HTTP status.
   * @param code - Stable problem code.
   * @param message - Safe detail text.
   * @param retryable - Whether the same request may be retried.
   * @param violations - Optional details returned as `errors`.
   */
  constructor(
    status: number,
    code: ApiProblemCode,
    message: string,
    retryable = false,
    violations?: readonly ApiProblemViolation[],
  ) {
    super(message)
    this.name = 'PublicApiServiceError'
    this.status = status
    this.code = code
    this.retryable = retryable
    this.violations = violations
  }
}

/**
 * Public API error を secret-safe な structured log fields へ変換します。
 *
 * Error message、stack、cause、provider response は意図的に含めません。
 */
export function toSafePublicApiErrorLog(error: unknown) {
  if (error instanceof PublicApiServiceError) {
    return {
      errorType: 'PublicApiServiceError',
      code: error.code,
      status: error.status,
    }
  }
  if (error instanceof DeveloperPlatformError) {
    return {
      errorType: 'DeveloperPlatformError',
      code: mapDeveloperPlatformProblemCode(error.status, error.code),
      status: error.status,
    }
  }
  if (error instanceof UnsafeWebhookUrlError) {
    return {
      errorType: 'UnsafeWebhookUrlError',
      code: 'unsafe_webhook_url',
      status: 400,
    }
  }
  return {
    errorType: 'InternalError',
    code: 'internal_error',
    status: 500,
  }
}

/**
 * Creates the developer management and versioned public API router mounted below `/api`.
 *
 * @param dependencies - Authenticated application ports and router configuration.
 * @returns A Hono router exposing management and public API routes.
 */
export function createPublicApiRouter(dependencies: PublicApiDependencies) {
  const router = new Hono<{ Variables: { requestId: string } }>()

  router.use('*', async (c, next) => {
    const requestId = readRequestId(c.req.header('X-Request-Id')) ??
      (dependencies.createRequestId ?? (() => crypto.randomUUID()))()
    c.set('requestId', requestId)
    c.header('X-Request-Id', requestId)
    if (isSecretBearingRequest(c.req.method, new URL(c.req.url).pathname)) {
      setSecretResponseHeaders(c)
    }
    await next()
    if (c.req.header('Origin')) {
      c.header(
        'Access-Control-Expose-Headers',
        [
          'Content-Disposition',
          'Idempotency-Replayed',
          'RateLimit-Limit',
          'RateLimit-Remaining',
          'RateLimit-Reset',
          'Retry-After',
          'X-RateLimit-Limit',
          'X-RateLimit-Remaining',
          'X-RateLimit-Reset',
          'X-Request-Id',
        ].join(','),
      )
    }
  })

  router.onError((error, c) => toProblemResponse(c, error, dependencies))

  router.get('/v1/openapi.json', (c) => c.json(dependencies.openApiDocument))

  router.post('/v1/oauth/token', async (c) => {
    setSecretResponseHeaders(c)
    // Without a trusted address (for example under the Bun server, which has no Lambda request
    // context) every such request shares one bucket, so wrong secrets stay bounded there too.
    await enforceOAuthTokenRateLimit(
      c,
      dependencies,
      `ip:${digestRateLimitSubject(resolveTrustedRequestSource(c))}`,
      OAUTH_TOKEN_IP_RATE_LIMIT,
    )
    const input = await readOAuthTokenInput(c)
    if (input.grantType !== 'client_credentials') {
      throw new PublicApiServiceError(400, 'invalid_request', 'grant_type must be client_credentials.')
    }
    const token = await dependencies.oauthCredentials.issueOAuthToken({
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      ...(input.scopes.length > 0 ? { scopes: input.scopes } : {}),
      // The client bucket counts only callers that proved the secret, so knowing the public
      // client_id is not enough to lock the client out. Wrong secrets count against the IP bucket.
      // It is keyed on the verified app's internal ID, so nothing from the request body is hashed.
      admitVerifiedClient: (client) => enforceOAuthTokenRateLimit(
        c,
        dependencies,
        `client:${client.oauthAppId}`,
        OAUTH_TOKEN_CLIENT_RATE_LIMIT,
      ),
    })
    return c.json({
      access_token: token.accessToken,
      token_type: token.tokenType,
      expires_in: token.expiresIn,
      scope: token.scopes.join(' '),
    })
  })

  router.get('/v1/me', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    return c.json(await requireDirectoryService(dependencies).getCredentialOwner(credential))
  })

  router.get('/v1/teams', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const locale = c.req.query('locale')
    if (locale !== undefined && locale !== 'ja' && locale !== 'en') {
      throw new PublicApiServiceError(400, 'invalid_request', 'locale must be ja or en.')
    }
    return c.json(await requireDirectoryService(dependencies).listTeams(credential, locale ?? 'ja'))
  })

  router.get('/v1/projects/:projectId/members', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    return c.json(await requireDirectoryService(dependencies).listProjectMembers(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('projectId'), 'Project ID'),
    ))
  })

  router.get('/v1/projects/:projectId/raid-log', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    return c.json(await requireDirectoryService(dependencies).listProjectRaidLog(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('projectId'), 'Project ID'),
    ))
  })

  router.get('/v1/projects/:projectId/charter', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    return c.json(await requireDirectoryService(dependencies).getProjectCharter(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('projectId'), 'Project ID'),
    ))
  })

  router.get('/v1/work-item-keys/:key', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await requireDirectoryService(dependencies).lookupWorkItemKey(
      credential,
      readWorkItemKeyParam(c.req.param('key')),
    ))
  })

  router.get('/v1/work-items', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const filters = readWorkItemFilters(c)
    return c.json(await createSignedContinuationPage(
      c,
      dependencies,
      {
        workspaceId: credential.workspaceId,
        actorId: `credential:${credential.credentialId}`,
        resource: '/v1/work-items',
        filters,
      },
      (continuation, limit) =>
        dependencies.workItems.list(credential, filters, continuation, limit),
      (item) => item.updatedAt,
    ))
  })

  router.get('/v1/work-item-types', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.listWorkItemTypes(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      c.req.query('assignedProjectId') === undefined ? undefined : readRouteId(c.req.query('assignedProjectId') ?? '', 'assignedProjectId'),
    ))
  })

  router.get('/v1/work-item-templates', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.listWorkItemTemplates(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
    ))
  })

  router.get('/v1/work-items/:workItemId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.get(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/acceptance-criteria', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.getAcceptanceCriteria(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/effort', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.getEffort(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/actual-dates', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.getActualDates(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/documents', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const documents = requireDocumentService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    return c.json(await createOrderedSignedContinuationPage(c, dependencies, {
      workspaceId: credential.workspaceId,
      actorId: `credential:${credential.credentialId}`,
      resource: `/v1/work-items/${encodeURIComponent(workItemId)}/documents`,
      filters: { teamId },
    }, (continuation, limit) => documents.listWorkItemDocuments(
      credential, teamId, workItemId, continuation, Math.min(limit, PUBLIC_WORK_ITEM_DOCUMENT_PAGE_MAX_LIMIT),
    )))
  })

  router.get('/v1/work-items/:workItemId/documents/:documentId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const documents = requireDocumentService(dependencies)
    const document = await documents.getWorkItemDocument(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
      readRouteId(c.req.param('documentId'), 'Document ID'),
    )
    c.header('Cache-Control', 'private, no-store')
    return c.json(document)
  })

  router.post('/v1/ask/candidates', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    if (!dependencies.ask) {
      throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Questions are not configured.', true)
    }
    let question: string
    try {
      question = parseWorkspaceAskCandidatesRequest(await readJson(c)).question
    } catch (error) {
      if (error instanceof TypeError) throw new PublicApiServiceError(400, 'invalid_request', error.message)
      throw error
    }
    c.header('Cache-Control', 'private, no-store')
    return c.json(await dependencies.ask.findCandidates(credential, question))
  })

  router.get('/v1/documents', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const documents = requireDocumentService(dependencies)
    const projectId = readOptionalQueryId(c.req.query('projectId'), 'projectId')
    const parentId = readOptionalQueryId(c.req.query('parentId'), 'parentId')
    c.header('Cache-Control', 'private, no-store')
    return c.json(await createOrderedSignedContinuationPage(c, dependencies, {
      workspaceId: credential.workspaceId,
      actorId: `credential:${credential.credentialId}`,
      resource: '/v1/documents',
      filters: { projectId, parentId },
    }, (continuation, limit) => documents.listDocuments(
      credential,
      { ...(projectId === undefined ? {} : { projectId }), ...(parentId === undefined ? {} : { parentId }) },
      continuation,
      Math.min(limit, PUBLIC_DOCUMENT_PAGE_MAX_LIMIT),
    )))
  })

  router.post('/v1/documents', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const documents = requireDocumentService(dependencies)
    const body = readCreatePublicDocumentRequest(await readJson(c))
    c.header('Cache-Control', 'private, no-store')
    return executeIdempotentJson(c, dependencies, credential, body, async (context) => ({
      status: 201,
      body: await documents.createDocument(credential, body, context),
    }), {
      authorizeReplay: () => documents.authorizeDocumentWrite(credential),
    })
  })

  router.get('/v1/documents/:documentId', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const documents = requireDocumentService(dependencies)
    return c.json(await documents.getDocument(credential, readRouteId(c.req.param('documentId'), 'Document ID')))
  })

  router.patch('/v1/documents/:documentId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const documents = requireDocumentService(dependencies)
    const documentId = readRouteId(c.req.param('documentId'), 'Document ID')
    const body = readUpdatePublicDocumentRequest(await readJson(c))
    c.header('Cache-Control', 'private, no-store')
    return executeIdempotentJson(c, dependencies, credential, { documentId, ...body }, async (context) => ({
      status: 200,
      body: await documents.updateDocument(credential, documentId, body, context),
    }), {
      authorizeReplay: async () => {
        await documents.authorizeDocumentWrite(credential)
        await documents.getDocument(credential, documentId)
      },
    })
  })

  router.get('/v1/work-items/:workItemId/attachments', async (c) => {
    // Set before any check so error responses carry the same cache policy as the list.
    c.header('Cache-Control', 'private, no-store')
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const attachments = requireAttachmentService(dependencies)
    const list = await attachments.listWorkItemAttachments(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    )
    return c.json(list)
  })

  router.get('/v1/work-items/:workItemId/attachments/:fileId/download', async (c) => {
    // Set before any check so error responses carry the same cache policy as the URL.
    c.header('Cache-Control', 'private, no-store')
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const attachments = requireAttachmentService(dependencies)
    const correlationId = c.req.header('X-Correlation-Id')?.trim()
    const download = await attachments.createWorkItemAttachmentDownload(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
      readRouteId(c.req.param('fileId'), 'File ID'),
      { requestId: c.get('requestId'), ...(correlationId ? { correlationId } : {}) },
    )
    return c.json(download)
  })

  router.get('/v1/work-items/:workItemId/key', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.getKey(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/hierarchy', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.getHierarchy(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/completion-gate', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await dependencies.workItems.getCompletionGate(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.get('/v1/work-items/:workItemId/relations', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    return c.json(await requireRelationService(dependencies).listRelations(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.post('/v1/work-items/:workItemId/relations', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const relations = requireRelationService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const body = readCreatePublicWorkItemRelationRequest(await readJson(c))
    return executeIdempotentJson(c, dependencies, credential, { teamId, workItemId, ...body }, async (context, idempotency) => ({
      status: 201,
      body: await relations.createRelation(credential, teamId, workItemId, body, context, idempotency),
    }), {
      authorizeReplay: () => relations.authorizeRelationChange(credential, teamId, workItemId, body.targetWorkItemId),
    })
  })

  router.get('/v1/work-items/:workItemId/web-links', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    return c.json(await requireWebLinkService(dependencies).listWebLinks(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.post('/v1/work-items/:workItemId/web-links', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const webLinks = requireWebLinkService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const body = readCreatePublicWorkItemWebLinkRequest(await readJson(c))
    return executeIdempotentJson(c, dependencies, credential, { teamId, workItemId, ...body }, async (context, idempotency) => ({
      status: 201,
      body: await webLinks.createWebLink(credential, teamId, workItemId, body, context, idempotency),
    }), {
      authorizeReplay: () => webLinks.authorizeWebLinkChange(credential, teamId, workItemId),
    })
  })

  router.delete('/v1/work-items/:workItemId/web-links/:linkId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const webLinks = requireWebLinkService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const linkId = readWebLinkId(c.req.param('linkId'))
    return executeIdempotentJson(c, dependencies, credential, { teamId, workItemId, linkId }, async (context, idempotency) => ({
      status: 200,
      body: await webLinks.deleteWebLink(credential, teamId, workItemId, linkId, context, idempotency),
    }), {
      authorizeReplay: () => webLinks.authorizeWebLinkChange(credential, teamId, workItemId),
    })
  })

  router.post('/v1/work-items/:workItemId/subtask-batches', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const relations = requireRelationService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const body = readCreatePublicSubtaskBatchRequest(await readJson(c))
    // Only the fingerprint of the list is kept with the key, so a later call with the same key and
    // another list is refused here, before the client creates any subtask.
    const authorize = () => relations.authorizeRelationChange(credential, teamId, workItemId, workItemId)
    return executeIdempotentJson(c, dependencies, credential, { teamId, workItemId, ...body }, async () => {
      await authorize()
      const batch: PublicSubtaskBatch = { schemaVersion: 1, teamId, workItemId, subtaskCount: body.subtasks.length }
      return { status: 201, body: batch }
    }, { authorizeReplay: authorize })
  })

  router.delete('/v1/work-items/:workItemId/relations/:targetWorkItemId/:relationType', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const relations = requireRelationService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const targetWorkItemId = readRouteId(c.req.param('targetWorkItemId'), 'Target Work Item ID')
    const type = readPublicWorkItemRelationType(c.req.param('relationType'))
    return executeIdempotentJson(c, dependencies, credential, { teamId, workItemId, targetWorkItemId, type }, async (context, idempotency) => ({
      status: 200,
      body: await relations.deleteRelation(credential, teamId, workItemId, targetWorkItemId, type, context, idempotency),
    }), {
      authorizeReplay: () => relations.authorizeRelationChange(credential, teamId, workItemId, targetWorkItemId),
    })
  })

  router.get('/v1/planning/entities', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    const type = c.req.query('type')
    if (!isPublicPlanningEntityType(type)) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        `type must be one of ${PUBLIC_PLANNING_ENTITY_TYPES.join(', ')}.`,
      )
    }
    return c.json(await requirePlanningService(dependencies).listEntities(credential, type, readPlanningScopeQuery(c)))
  })

  router.post('/v1/planning/milestones', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const planning = requirePlanningService(dependencies)
    const body = readCreatePublicMilestoneRequest(await readJson(c))
    return executeIdempotentJson(c, dependencies, credential, body, async (context) => ({
      status: 201,
      body: await planning.createMilestone(credential, body, context),
    }), {
      authorizeReplay: (storedBody) => planning.authorizeMilestoneCreate(credential, body, storedBody),
    })
  })

  router.patch('/v1/planning/milestones/:milestoneId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const planning = requirePlanningService(dependencies)
    const milestoneId = readRouteId(c.req.param('milestoneId'), 'Milestone ID')
    const body = readUpdatePublicMilestoneRequest(await readJson(c))
    return executeIdempotentJson(c, dependencies, credential, { milestoneId, ...body }, async (context, idempotency) => ({
      status: 200,
      body: await planning.updateMilestone(credential, milestoneId, body, context, idempotency),
    }), {
      authorizeReplay: () => planning.authorizeMilestoneUpdate(credential, milestoneId),
    })
  })

  router.get('/v1/work-items/:workItemId/planning', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    return c.json(await requirePlanningService(dependencies).getWorkItemPlanning(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readRouteId(c.req.param('workItemId'), 'Work Item ID'),
    ))
  })

  router.put('/v1/work-items/:workItemId/planning', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const planning = requirePlanningService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const body = readUpdatePublicWorkItemPlanningRequest(await readJson(c))
    return executeIdempotentJson(c, dependencies, credential, { teamId, workItemId, ...body }, async (_context, idempotency) => ({
      status: 200,
      body: await planning.updateWorkItemPlanning(credential, teamId, workItemId, body, idempotency),
    }), {
      authorizeReplay: (storedBody) => planning.authorizeWorkItemPlanningChange(credential, teamId, workItemId, storedBody),
    })
  })

  router.get('/v1/planning/status-updates', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    c.header('Cache-Control', 'private, no-store')
    const cursor = c.req.query('cursor')
    return c.json(await requirePlanningService(dependencies).listStatusUpdates(
      credential,
      readPlanningUpdateTargetQuery(c),
      readPageLimit(c.req.query('limit')),
      cursor === undefined ? undefined : readOpaquePlanningCursor(cursor),
    ))
  })

  router.post('/v1/planning/status-updates', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const planning = requirePlanningService(dependencies)
    const body = readCreatePublicPlanningStatusUpdateRequest(await readJson(c))
    return executeIdempotentJson(c, dependencies, credential, body, async (context) => ({
      status: 201,
      body: await planning.publishStatusUpdate(credential, body, context),
    }), {
      authorizeReplay: (storedBody) => planning.authorizeStatusUpdateReplay(credential, body.target, storedBody),
    })
  })

  router.get('/v1/work-items/:workItemId/comments', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const assignedProjectId = c.req.query('assignedProjectId') === undefined ? undefined : readRouteId(c.req.query('assignedProjectId') ?? '', 'assignedProjectId')
    return c.json(await createSignedContinuationPage(c, dependencies, {
      workspaceId: credential.workspaceId,
      actorId: `credential:${credential.credentialId}`,
      resource: `/v1/work-items/${encodeURIComponent(workItemId)}/comments`,
      filters: { teamId, ...(assignedProjectId ? { assignedProjectId } : {}) },
    }, (continuation, limit) => dependencies.workItems.listComments(
      credential, teamId, workItemId, continuation, limit, assignedProjectId,
    ), (comment) => comment.createdAt))
  })

  router.post('/v1/work-items/:workItemId/comments', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const assignedProjectId = c.req.query('assignedProjectId') === undefined ? undefined : readRouteId(c.req.query('assignedProjectId') ?? '', 'assignedProjectId')
    const assigneeUserId = c.req.query('assigneeUserId') === undefined ? undefined : readRouteId(c.req.query('assigneeUserId') ?? '', 'assigneeUserId')
    const input = requireRecord(await readJson(c), 'Comment body is required.')
    assertAllowedFields(input, ['body', 'agentRunId', 'agentInstanceId'], 'Comment')
    const body = readRequiredString(input.body, 'body')
    const { fence: rawFence } = splitAgentRunMutationFence(input)
    const agentRunFence = readAgentRunMutationFence(rawFence)
    return executeIdempotentJson(c, dependencies, credential, { body, ...rawFence }, async (context) => ({
      status: 201,
      body: await dependencies.workItems.addComment(
        credential, teamId, workItemId, body, context, assignedProjectId, assigneeUserId, agentRunFence,
      ),
    }), {
      authorizeReplay: () => dependencies.workItems.authorizeComment(credential, teamId, workItemId, assignedProjectId, assigneeUserId),
    })
  })

  router.post('/v1/work-items/:workItemId/work-item-type-preview', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const body = readPreviewPublicWorkItemTypeChangeRequest(await readJson(c))
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const preview = await dependencies.workItems.previewTypeChange(
      credential,
      teamId,
      workItemId,
      body,
    )
    return c.json(projectPublicWorkItemTypeChangePreview(preview, undefined))
  })

  router.post('/v1/work-items', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const body = readCreatePublicWorkItemRequest(await readJson(c))
    return executeIdempotentJson(
      c,
      dependencies,
      credential,
      body,
      async (mutationContext) => ({
        status: 201,
        body: await dependencies.workItems.create(credential, body, mutationContext),
      }),
      {
        authorizeReplay: (storedBody) =>
          dependencies.workItems.authorizeCreate(credential, body, storedBody, c.get('requestId')),
      },
    )
  })

  router.patch('/v1/work-items/:workItemId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const { rest, fence: rawFence } = splitAgentRunMutationFence(
      requireRecord(await readJson(c), 'Work Item patch is required.'),
    )
    const body = readUpdatePublicWorkItemRequest(rest)
    const agentRunFence = readAgentRunMutationFence(rawFence)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    return executeIdempotentJson(
      c,
      dependencies,
      credential,
      { ...body, ...rawFence },
      async (
        mutationContext,
        idempotency,
      ) => ({
        status: 200,
        body: await dependencies.workItems.update(
          credential,
          teamId,
          workItemId,
          body,
          mutationContext,
          idempotency,
          agentRunFence,
        ),
      }),
      {
        authorizeReplay: () =>
          dependencies.workItems.authorizeUpdate(credential, teamId, workItemId, body),
      },
    )
  })

  router.delete('/v1/work-items/:workItemId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:delete'])
    const body = readDeletePublicWorkItemRequest(await readJson(c))
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    return executeIdempotentJson(
      c,
      dependencies,
      credential,
      body,
      async (
        mutationContext,
        idempotency,
      ) => {
        await dependencies.workItems.delete(
          credential,
          teamId,
          workItemId,
          body.expectedRevision,
          mutationContext,
          idempotency,
        )
        return { status: 204, body: null }
      },
      {
        authorizeReplay: () =>
          dependencies.workItems.authorizeDelete(credential, teamId, workItemId),
      },
    )
  })

  router.post('/v1/work-items/:workItemId/agent-runs', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const agentRuns = requireAgentRunService(dependencies)
    const rawBody = await readJson(c)
    const input = readStartAgentRunRequest(rawBody)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    return executeIdempotentJson(c, dependencies, credential, rawBody, async (context, idempotency) => ({
      status: 201,
      body: await agentRuns.start(credential, teamId, workItemId, input, context, idempotency),
    }), {
      authorizeReplay: () => agentRuns.authorizeStart(credential, teamId, workItemId),
    })
  })

  router.get('/v1/work-items/:workItemId/agent-runs', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const agentRuns = requireAgentRunService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    return c.json(await createOrderedSignedContinuationPage(c, dependencies, {
      workspaceId: credential.workspaceId,
      actorId: `credential:${credential.credentialId}`,
      resource: `/v1/work-items/${encodeURIComponent(workItemId)}/agent-runs`,
      filters: { teamId },
    }, (continuation, limit) => agentRuns.listWorkItemRuns(credential, teamId, workItemId, continuation, limit)))
  })

  router.get('/v1/work-items/:workItemId/agent-run-questions', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const agentRuns = requireAgentRunService(dependencies)
    if (!agentRuns.listWorkItemQuestions) {
      throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Agent Run questions are not configured.', true)
    }
    const listQuestions = agentRuns.listWorkItemQuestions.bind(agentRuns)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const questions = await createOrderedSignedContinuationPage(c, dependencies, {
      workspaceId: credential.workspaceId,
      actorId: `credential:${credential.credentialId}`,
      resource: `/v1/work-items/${encodeURIComponent(workItemId)}/agent-run-questions`,
      filters: { teamId },
    }, (continuation, limit) => listQuestions(credential, teamId, workItemId, continuation, limit))
    c.header('Cache-Control', 'private, no-store')
    return c.json(questions)
  })

  router.get('/v1/agent-runs', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const agentRuns = requireAgentRunService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const stateQuery = c.req.query('state') ?? 'active'
    if (stateQuery !== 'active' && stateQuery !== 'finished') {
      throw new PublicApiServiceError(400, 'invalid_request', 'state must be active or finished.')
    }
    const instanceId = c.req.query('instanceId')
    const assigneeUserId = c.req.query('assigneeUserId') === undefined
      ? undefined
      : readRouteId(c.req.query('assigneeUserId') ?? '', 'assigneeUserId')
    const workItemId = c.req.query('workItemId') === undefined
      ? undefined
      : readRouteId(c.req.query('workItemId') ?? '', 'workItemId')
    if (workItemId !== undefined && stateQuery !== 'active') {
      throw new PublicApiServiceError(400, 'invalid_request', 'workItemId can be combined only with state=active.')
    }
    const filters: PublicAgentRunListFilters = {
      state: stateQuery,
      ...(instanceId === undefined ? {} : { instanceIdHash: hashAgentInstanceId(readAgentInstanceId(instanceId, '/instanceId')) }),
      ...(assigneeUserId === undefined ? {} : { assigneeUserId }),
      ...(workItemId === undefined ? {} : { workItemId }),
    }
    return c.json(await createOrderedSignedContinuationPage(c, dependencies, {
      workspaceId: credential.workspaceId,
      actorId: `credential:${credential.credentialId}`,
      resource: '/v1/agent-runs',
      filters: {
        teamId,
        state: filters.state,
        ...(filters.instanceIdHash ? { instanceIdHash: filters.instanceIdHash } : {}),
        ...(filters.assigneeUserId ? { assigneeUserId: filters.assigneeUserId } : {}),
        ...(filters.workItemId ? { workItemId: filters.workItemId } : {}),
      },
    }, (continuation, limit) => agentRuns.list(credential, teamId, filters, continuation, limit)))
  })

  router.get('/v1/agent-runs/:runId', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const agentRuns = requireAgentRunService(dependencies)
    return c.json(await agentRuns.get(
      credential,
      readRequiredQuery(c.req.query('teamId'), 'teamId'),
      readAgentRunId(c.req.param('runId'), '/runId'),
    ))
  })

  router.post('/v1/agent-telemetry/v1/logs', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const contentType = (c.req.header('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      // OTLP/HTTP exporters send protobuf by default; only the JSON encoding is accepted.
      throw new PublicApiServiceError(415, 'invalid_request', 'Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json; only OTLP/HTTP JSON is accepted.')
    }
    const telemetry = requireAgentTelemetryService(dependencies)
    const correlationId = c.req.header('X-Correlation-Id')?.trim()
    const result = await telemetry.ingestLogs(credential, await readJson(c), {
      requestId: c.get('requestId'),
      ...(correlationId ? { correlationId } : {}),
    })
    // OTLP partial success: the exporter must not retry refused records. With no refused record it
    // carries only a warning, which the OTLP spec allows with rejectedLogRecords 0.
    const messages = [
      ...(result.rejectedRecords === 0 ? [] : ['Some usage records were malformed or outside the accepted time window.']),
      ...(result.warning === undefined ? [] : [result.warning]),
    ]
    return c.json(messages.length === 0
      ? {}
      : {
          partialSuccess: {
            rejectedLogRecords: String(result.rejectedRecords),
            errorMessage: messages.join(' '),
          },
        })
  })

  router.post('/v1/agent-runs/:runId/heartbeat', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const agentRuns = requireAgentRunService(dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const runId = readAgentRunId(c.req.param('runId'), '/runId')
    const instanceIdHash = readHeartbeatAgentRunRequest(await readJson(c))
    try {
      return c.json(await agentRuns.heartbeat(credential, teamId, runId, instanceIdHash))
    } catch (error) {
      if (error instanceof AgentRunError && error.retryAfterSeconds !== undefined) {
        c.header('Retry-After', String(error.retryAfterSeconds))
      }
      throw error
    }
  })

  router.post('/v1/agent-runs/:runId/finish', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const agentRuns = requireAgentRunService(dependencies)
    const rawBody = await readJson(c)
    const finishRequest = readFinishAgentRunRequest(rawBody)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const runId = readAgentRunId(c.req.param('runId'), '/runId')
    return executeIdempotentJson(c, dependencies, credential, rawBody, async (context, idempotency) => ({
      status: 200,
      body: await agentRuns.finish(credential, teamId, runId, finishRequest, context, idempotency),
    }), {
      authorizeReplay: () => agentRuns.authorizeFinish(credential, teamId, runId, finishRequest.instanceIdHash),
    })
  })

  router.post('/v1/agent-runs/:runId/reports', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const agentRuns = requireAgentRunService(dependencies)
    const rawBody = await readJson(c)
    const reportRequest = readReportAgentRunRequest(rawBody)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const runId = readAgentRunId(c.req.param('runId'), '/runId')
    const assignedProjectId = c.req.query('assignedProjectId') === undefined
      ? undefined
      : readRouteId(c.req.query('assignedProjectId') ?? '', 'assignedProjectId')
    return executeIdempotentJson(c, dependencies, credential, rawBody, async (context, idempotency) => ({
      status: 201,
      body: await agentRuns.report(credential, teamId, runId, reportRequest, context, idempotency, assignedProjectId),
    }), {
      authorizeReplay: () => agentRuns.authorizeReport(
        credential, teamId, runId, reportRequest.instanceIdHash, assignedProjectId, c.req.header('X-Correlation-Id')?.trim(),
      ),
    })
  })

  router.post('/v1/work-items/:workItemId/agent-runs/resume', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const agentRuns = requireAgentRunService(dependencies)
    const rawBody = await readJson(c)
    const input = readResumeAgentRunRequest(rawBody)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    return executeIdempotentJson(c, dependencies, credential, rawBody, async (context, idempotency) => ({
      status: 201,
      body: await agentRuns.resume(credential, teamId, workItemId, input, context, idempotency),
    }), {
      authorizeReplay: () => agentRuns.authorizeResume(credential, teamId, workItemId),
    })
  })

  router.post('/v1/work-items/:workItemId/agent-runs/:runId/take-over', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:write'])
    const agentRuns = requireAgentRunService(dependencies)
    const rawBody = await readJson(c)
    const input = readTakeOverAgentRunRequest(rawBody)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const runId = readAgentRunId(c.req.param('runId'), '/runId')
    return executeIdempotentJson(c, dependencies, credential, rawBody, async (context, idempotency) => ({
      status: 201,
      body: await agentRuns.takeOver(credential, teamId, workItemId, runId, input, context, idempotency),
    }), {
      authorizeReplay: () => agentRuns.authorizeTakeOver(credential, teamId, workItemId),
    })
  })

  router.get('/v1/agent-settings', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const agentRuns = requireAgentRunService(dependencies)
    return c.json(await agentRuns.getSettings(credential, readRequiredQuery(c.req.query('teamId'), 'teamId')))
  })

  router.get('/v1/agent-context', async (c) => {
    const credential = await authenticatePublicRequest(c, dependencies, ['work-items:read'])
    const agentRuns = requireAgentRunService(dependencies)
    return c.json(await agentRuns.getContext(
      credential, readRequiredQuery(c.req.query('teamId'), 'teamId'), c.req.header('X-Correlation-Id')?.trim(),
    ))
  })

  router.get('/v1/work-items/:workItemId/external-links', async (c) => {
    const credential = await authenticatePublicRequest(
      c,
      dependencies,
      ['work-items:read', 'integrations:read'],
    )
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    await dependencies.workItems.authorizeExternalLink(credential, teamId, workItemId, false)
    const links = await dependencies.externalLinks.listExternalWorkItemLinks({
      workspaceId: credential.workspaceId,
      teamId,
      workItemId,
    })
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      {
        workspaceId: credential.workspaceId,
        actorId: `credential:${credential.credentialId}`,
        resource: '/v1/work-items/{workItemId}/external-links',
        filters: { teamId, workItemId },
      },
      links,
      (link) => link.createdAt,
    ))
  })

  router.post('/v1/work-items/:workItemId/external-links', async (c) => {
    const credential = await authenticatePublicRequest(
      c,
      dependencies,
      ['work-items:write', 'integrations:write'],
    )
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const body = readExternalLinkInput(await readJson(c))
    await dependencies.workItems.authorizeExternalLink(credential, teamId, workItemId, true)
    return executeIdempotentJson(c, dependencies, credential, body, async (_context, idempotency) => ({
      status: 201,
      body: await createExternalLinkWithTarget(
        dependencies,
        credential.workspaceId,
        teamId,
        workItemId,
        body,
        idempotency,
      ),
    }))
  })

  router.delete('/v1/work-items/:workItemId/external-links/:linkId', async (c) => {
    const credential = await authenticatePublicRequest(
      c,
      dependencies,
      ['work-items:write', 'integrations:write'],
    )
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const linkId = readRouteId(c.req.param('linkId'), 'External link ID')
    return executeIdempotentJson(
      c,
      dependencies,
      credential,
      { teamId, workItemId, linkId },
      async (
        _context,
        idempotency,
      ) => {
        await dependencies.workItems.authorizeExternalLink(
          credential,
          teamId,
          workItemId,
          true,
        )
        await dependencies.externalLinks.deleteExternalWorkItemLink({
          workspaceId: credential.workspaceId,
          teamId,
          workItemId,
          linkId,
          deletedByActorId: `credential:${credential.credentialId}`,
          idempotency,
        })
        return { status: 204, body: null }
      },
      {
        authorizeReplay: () =>
          dependencies.workItems.authorizeExternalLink(
            credential,
            teamId,
            workItemId,
            true,
          ),
      },
    )
  })

  router.get('/developer', async (c) => {
    const principal = await requireManagementCapability(
      c,
      dependencies,
      'canManageCredentials',
    )
    const [
      apiKeys,
      oauthApps,
      webhookSubscriptions,
      deliveryPage,
      connectors,
      imports,
    ] =
      await Promise.all([
        dependencies.apiKeys.listApiKeys(principal.workspaceId),
        dependencies.oauthCredentials.listOAuthApps(principal.workspaceId),
        dependencies.webhookSubscriptions.listWebhookSubscriptions(principal.workspaceId),
        dependencies.webhookDeliveries.listWebhookDeliveries({
          workspaceId: principal.workspaceId,
          limit: 20,
        }),
        dependencies.connectors.listConnectors(principal.workspaceId),
        listAuthorizedImportJobs(dependencies.imports, dependencies.workItems, principal),
      ])
    return c.json({
      capabilities: principal.capabilities,
      apiKeys,
      oauthApps,
      webhookSubscriptions,
      webhookDeliveries: deliveryPage.deliveries,
      connectors,
      imports,
    } satisfies DeveloperPlatformOverview)
  })

  router.post('/developer/api-keys', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const input = readCreateApiKeyInput(await readJson(c))
    return executeManagementIdempotentJson(c, dependencies, principal, input, async (
      _context,
      idempotency,
    ) => ({
      status: 201,
      body: await dependencies.apiKeys.createApiKey({
        workspaceId: principal.workspaceId,
        createdByUserId: principal.userId,
        input,
        issuance: 'workspace',
        idempotency,
      }),
    }))
  })

  router.get('/developer/api-keys', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const apiKeys = await dependencies.apiKeys.listApiKeys(principal.workspaceId)
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      managementCursorScope(principal, '/developer/api-keys'),
      apiKeys,
      (apiKey) => apiKey.createdAt,
    ))
  })

  router.get('/developer/api-keys/:apiKeyId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const apiKeyId = readRouteId(c.req.param('apiKeyId'), 'API key ID')
    const apiKey = (await dependencies.apiKeys.listApiKeys(principal.workspaceId))
      .find((candidate) => candidate.id === apiKeyId)
    if (!apiKey) throw new PublicApiServiceError(404, 'not_found', 'API key was not found.')
    return c.json(apiKey)
  })

  router.post('/developer/api-keys/:apiKeyId/rotate', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const apiKeyId = readRouteId(c.req.param('apiKeyId'), 'API key ID')
    const apiKey = (await dependencies.apiKeys.listApiKeys(principal.workspaceId))
      .find((candidate) => candidate.id === apiKeyId)
    requireResourceCreator(apiKey, principal.userId, 'API key')
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { apiKeyId },
      async (_context, idempotency) => ({
        status: 200,
        body: await dependencies.apiKeys.rotateApiKey({
          workspaceId: principal.workspaceId,
          apiKeyId,
          actorUserId: principal.userId,
          idempotency,
        }),
      }),
    )
  })

  router.delete('/developer/api-keys/:apiKeyId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const apiKeyId = readRouteId(c.req.param('apiKeyId'), 'API key ID')
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { apiKeyId },
      async () => ({
        status: 200,
        body: await dependencies.apiKeys.revokeApiKey({
          workspaceId: principal.workspaceId,
          apiKeyId,
          actorUserId: principal.userId,
        }),
      }),
    )
  })

  router.get('/developer/credential-policy', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const [policy, personalApiKeys] = await Promise.all([
      dependencies.apiKeys.getPersonalCredentialPolicy(principal.workspaceId),
      dependencies.apiKeys.listPersonalApiKeys(principal.workspaceId),
    ])
    return c.json({
      policy,
      personalApiKeyIds: personalApiKeys.map((apiKey) => apiKey.id),
    } satisfies PersonalCredentialAdministration)
  })

  router.put('/developer/credential-policy', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const input = readUpdatePersonalCredentialPolicyInput(await readJson(c))
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      input,
      async (_context, idempotency) => ({
        status: 200,
        body: await dependencies.apiKeys.updatePersonalCredentialPolicy({
          workspaceId: principal.workspaceId,
          updatedByUserId: principal.userId,
          input,
          idempotency,
        }),
      }),
    )
  })

  router.get('/developer/me/agent-connection', async (c) => {
    const principal = await authenticateManagementRequest(c, dependencies)
    const [policy, apiKeys] = await Promise.all([
      dependencies.apiKeys.getPersonalCredentialPolicy(principal.workspaceId),
      dependencies.apiKeys.listPersonalApiKeys(principal.workspaceId, principal.userId),
    ])
    const decision = decidePersonalCredentialIssuance(
      principal.personalCredentialEligibility ?? 'guest',
      policy,
    )
    return c.json({
      memberId: principal.userId,
      canIssue: decision.canIssue,
      ...(decision.blockedReason ? { issuanceBlockedReason: decision.blockedReason } : {}),
      policy,
      scopes: [...PERSONAL_API_KEY_SCOPES],
      maxLifetimeDays: PERSONAL_API_KEY_MAX_LIFETIME_DAYS,
      apiKeys,
    } satisfies PersonalAgentCredentialOverview)
  })

  router.post('/developer/me/api-keys', async (c) => {
    const principal = await requirePersonalCredentialIssuance(c, dependencies)
    const input = readCreatePersonalApiKeyInput(await readJson(c), dependencies.now?.() ?? new Date())
    return executeManagementIdempotentJson(c, dependencies, principal, input, async (
      _context,
      idempotency,
    ) => ({
      status: 201,
      body: await dependencies.apiKeys.createApiKey({
        workspaceId: principal.workspaceId,
        createdByUserId: principal.userId,
        input: {
          name: input.name,
          scopes: input.scopes ?? [...PERSONAL_API_KEY_SCOPES],
          expiresAt: input.expiresAt,
        },
        issuance: 'personal',
        idempotency,
      }),
    }))
  })

  router.post('/developer/me/api-keys/:apiKeyId/rotate', async (c) => {
    const principal = await requirePersonalCredentialIssuance(c, dependencies)
    const apiKeyId = readRouteId(c.req.param('apiKeyId'), 'API key ID')
    const input = readRotatePersonalApiKeyInput(await readJson(c), dependencies.now?.() ?? new Date())
    await requireOwnPersonalApiKey(dependencies, principal, apiKeyId)
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { apiKeyId, ...input },
      async (_context, idempotency) => ({
        status: 200,
        body: await dependencies.apiKeys.rotateApiKey({
          workspaceId: principal.workspaceId,
          apiKeyId,
          expiresAt: input.expiresAt,
          actorUserId: principal.userId,
          idempotency,
        }),
      }),
    )
  })

  router.delete('/developer/me/api-keys/:apiKeyId', async (c) => {
    const principal = await authenticateManagementRequest(c, dependencies)
    const apiKeyId = readRouteId(c.req.param('apiKeyId'), 'API key ID')
    await requireOwnPersonalApiKey(dependencies, principal, apiKeyId)
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { apiKeyId },
      async () => ({
        status: 200,
        body: await dependencies.apiKeys.revokeApiKey({
          workspaceId: principal.workspaceId,
          apiKeyId,
          actorUserId: principal.userId,
        }),
      }),
    )
  })

  router.post('/developer/oauth-apps', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const input = readCreateOAuthAppInput(await readJson(c))
    return executeManagementIdempotentJson(c, dependencies, principal, input, async (
      _context,
      idempotency,
    ) => ({
      status: 201,
      body: await dependencies.oauthCredentials.createOAuthApp({
        workspaceId: principal.workspaceId,
        createdByUserId: principal.userId,
        input,
        idempotency,
      }),
    }))
  })

  router.get('/developer/oauth-apps', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const oauthApps = await dependencies.oauthCredentials.listOAuthApps(principal.workspaceId)
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      managementCursorScope(principal, '/developer/oauth-apps'),
      oauthApps,
      (oauthApp) => oauthApp.createdAt,
    ))
  })

  router.get('/developer/oauth-apps/:oauthAppId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const oauthAppId = readRouteId(c.req.param('oauthAppId'), 'OAuth app ID')
    const oauthApp = (await dependencies.oauthCredentials.listOAuthApps(principal.workspaceId))
      .find((candidate) => candidate.id === oauthAppId)
    if (!oauthApp) throw new PublicApiServiceError(404, 'not_found', 'OAuth app was not found.')
    return c.json(oauthApp)
  })

  router.post('/developer/oauth-apps/:oauthAppId/rotate-secret', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const oauthAppId = readRouteId(c.req.param('oauthAppId'), 'OAuth app ID')
    const oauthApp = (await dependencies.oauthCredentials.listOAuthApps(principal.workspaceId))
      .find((candidate) => candidate.id === oauthAppId)
    requireResourceCreator(oauthApp, principal.userId, 'OAuth app')
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { oauthAppId },
      async (_context, idempotency) => ({
        status: 200,
        body: await dependencies.oauthCredentials.rotateOAuthClientSecret({
          workspaceId: principal.workspaceId,
          oauthAppId,
          actorUserId: principal.userId,
          idempotency,
        }),
      }),
    )
  })

  router.delete('/developer/oauth-apps/:oauthAppId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageCredentials')
    const oauthAppId = readRouteId(c.req.param('oauthAppId'), 'OAuth app ID')
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { oauthAppId },
      async () => ({
        status: 200,
        body: await dependencies.oauthCredentials.revokeOAuthApp({
          workspaceId: principal.workspaceId,
          oauthAppId,
          actorUserId: principal.userId,
        }),
      }),
    )
  })

  router.get('/developer/webhook-subscriptions', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const subscriptions = await dependencies.webhookSubscriptions.listWebhookSubscriptions(
      principal.workspaceId,
    )
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      managementCursorScope(principal, '/developer/webhook-subscriptions'),
      subscriptions,
      (subscription) => subscription.createdAt,
    ))
  })

  router.post('/developer/webhook-subscriptions', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const input = readCreateWebhookSubscriptionInput(await readJson(c))
    await dependencies.workItems.authorizeWebhookTeams(principal, input.teamIds)
    await assertSafeWebhookUrl(input.url)
    return executeManagementIdempotentJson(c, dependencies, principal, input, async (
      _context,
      idempotency,
    ) => {
      const result = await dependencies.webhookSubscriptions.createWebhookSubscription({
        workspaceId: principal.workspaceId,
        createdByUserId: principal.userId,
        input,
        idempotency,
      })
      return {
        status: 201,
        body: {
          subscription: result.subscription,
          signingSecret: result.signingSecret,
        },
      }
    })
  })

  router.get('/developer/webhook-subscriptions/:subscriptionId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const subscriptionId = readRouteId(
      c.req.param('subscriptionId'),
      'Webhook subscription ID',
    )
    const subscription = (await dependencies.webhookSubscriptions.listWebhookSubscriptions(
      principal.workspaceId,
    ))
      .find((candidate) => candidate.id === subscriptionId)
    if (!subscription) {
      throw new PublicApiServiceError(404, 'not_found', 'Webhook subscription was not found.')
    }
    return c.json(subscription)
  })

  router.patch('/developer/webhook-subscriptions/:subscriptionId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const subscriptionId = readRouteId(
      c.req.param('subscriptionId'),
      'Webhook subscription ID',
    )
    const input = readUpdateWebhookSubscriptionInput(await readJson(c))
    const subscription = await requireWebhookSubscriptionCreator(
      dependencies.webhookSubscriptions,
      principal,
      subscriptionId,
    )
    await dependencies.workItems.authorizeWebhookTeams(principal, subscription.teamIds)
    if (input.url) await assertSafeWebhookUrl(input.url)
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { subscriptionId, ...input },
      async (_context, idempotency) => ({
        status: 200,
        body: await dependencies.webhookSubscriptions.updateWebhookSubscription({
          workspaceId: principal.workspaceId,
          subscriptionId,
          actorUserId: principal.userId,
          input,
          idempotency,
        }),
      }),
    )
  })

  router.post('/developer/webhook-subscriptions/:subscriptionId/rotate-secret', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const subscriptionId = readRouteId(c.req.param('subscriptionId'), 'Webhook subscription ID')
    const subscription = await requireWebhookSubscriptionCreator(
      dependencies.webhookSubscriptions,
      principal,
      subscriptionId,
    )
    await dependencies.workItems.authorizeWebhookTeams(principal, subscription.teamIds)
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { subscriptionId },
      async (_context, idempotency) => {
        const result = await dependencies.webhookSubscriptions.rotateWebhookSecret({
          workspaceId: principal.workspaceId,
          subscriptionId,
          actorUserId: principal.userId,
          idempotency,
        })
        return {
          status: 200,
          body: {
            subscription: result.subscription,
            signingSecret: result.signingSecret,
          },
        }
      },
    )
  })

  router.delete('/developer/webhook-subscriptions/:subscriptionId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const subscriptionId = readRouteId(c.req.param('subscriptionId'), 'Webhook subscription ID')
    const subscription = await requireWebhookSubscriptionCreator(
      dependencies.webhookSubscriptions,
      principal,
      subscriptionId,
    )
    await dependencies.workItems.authorizeWebhookTeams(principal, subscription.teamIds)
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { subscriptionId },
      async (_context, idempotency) => {
        const response = { status: 204 as const, body: null }
        await dependencies.webhookSubscriptions.setWebhookSubscriptionStatus({
          workspaceId: principal.workspaceId,
          subscriptionId,
          actorUserId: principal.userId,
          status: 'disabled',
          idempotency,
          idempotencyResponse: response,
        })
        return response
      },
    )
  })

  router.get('/developer/webhook-deliveries', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const subscriptionId = c.req.query('subscriptionId')
      ? readRequiredQuery(c.req.query('subscriptionId'), 'subscriptionId')
      : undefined
    return c.json(await createSignedContinuationPage(
      c,
      dependencies,
      managementCursorScope(
        principal,
        '/developer/webhook-deliveries',
        { subscriptionId },
      ),
      async (continuation, limit) => {
        const page = await dependencies.webhookDeliveries.listWebhookDeliveries({
          workspaceId: principal.workspaceId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...(continuation ? { cursor: continuation } : {}),
          limit,
        })
        return {
          items: page.deliveries,
          hasMore: page.nextCursor !== undefined,
          ...(page.nextCursor ? { nextContinuation: page.nextCursor } : {}),
        }
      },
      (delivery) => delivery.createdAt,
    ))
  })

  router.get('/developer/webhook-deliveries/:deliveryId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const deliveryId = readRouteId(c.req.param('deliveryId'), 'Webhook delivery ID')
    return c.json(await dependencies.webhookDeliveries.getWebhookDelivery({
      workspaceId: principal.workspaceId,
      deliveryId,
    }))
  })

  router.post('/developer/webhook-deliveries/:deliveryId/replay', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageWebhooks')
    const deliveryId = readRouteId(c.req.param('deliveryId'), 'Webhook delivery ID')
    if (!dependencies.queueWebhookDelivery) {
      readIdempotencyKey(c.req.header('Idempotency-Key'))
      throw unavailableManagementMutation('Webhook replay queue')
    }
    const requestedDelivery = await dependencies.webhookDeliveries.getWebhookDelivery({
      workspaceId: principal.workspaceId,
      deliveryId,
    })
    const subscription = await requireWebhookSubscriptionCreator(
      dependencies.webhookSubscriptions,
      principal,
      requestedDelivery.subscriptionId,
    )
    await dependencies.workItems.authorizeWebhookTeams(principal, subscription.teamIds)
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { deliveryId },
      async (_context, idempotency) => {
        const delivery = await dependencies.webhookDeliveries.replayWebhookDelivery({
          workspaceId: principal.workspaceId,
          deliveryId,
          operationId: createHash('sha256')
            .update(
              `webhook-replay-operation-v1\0${principal.workspaceId}\0` +
                `${idempotency.credentialId}\0${idempotency.idempotencyKey}\0` +
                idempotency.requestFingerprint,
            )
            .digest('hex'),
        })
        await dependencies.queueWebhookDelivery!(principal.workspaceId, delivery.id)
        return { status: 202, body: delivery }
      },
    )
  })

  router.get('/developer/connectors', async (c) => {
    await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const category = c.req.query('category')
    if (
      category !== undefined &&
      !['source-control', 'chat', 'email', 'calendar', 'cloud-storage'].includes(category)
    ) {
      throw new PublicApiServiceError(400, 'invalid_request', 'Connector category is invalid.')
    }
    const configuredProviders = new Set(
      await dependencies.listConfiguredConnectorProviders?.() ?? [],
    )
    return c.json(
      connectorCatalog.filter((connector) =>
        configuredProviders.has(connector.provider) &&
        (category === undefined || connector.category === category)
      ),
    )
  })

  router.get('/developer/connector-oauth/callback', async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    c.header('Referrer-Policy', 'no-referrer')
    if (!dependencies.connectorAuthorization) {
      throw unavailableManagementMutation('Connector OAuth callback')
    }
    const state = readOAuthCallbackValue(c.req.query('state'), 'OAuth state', 2_048)
    const fragment = new URLSearchParams({ state })
    if (c.req.query('error') !== undefined) {
      fragment.set('cancelled', 'true')
    } else {
      fragment.set(
        'code',
        readOAuthCallbackValue(c.req.query('code'), 'OAuth authorization code', 8_192),
      )
    }
    // The provider redirect carries no Mukuroji credential, so completing here would let anyone
    // holding the authorization URL install their provider account. Hand the values to the Web app
    // in the fragment, which is not sent to servers or in Referer, and let the signed-in user who
    // started the flow complete it.
    return c.redirect(
      `${dependencies.connectorOAuthWebOrigin ?? ''}${CONNECTOR_OAUTH_CALLBACK_APP_PATH}` +
        `#${fragment.toString()}`,
      303,
    )
  })

  router.post('/developer/connector-oauth/complete', async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const input = readCompleteConnectorOAuthInput(await readJson(c))
    if (!dependencies.connectorAuthorization) {
      readIdempotencyKey(c.req.header('Idempotency-Key'))
      throw unavailableManagementMutation('Connector OAuth completion')
    }
    // The state names one single-use flow, so it identifies the request without keeping a
    // digest of the provider's authorization code in the idempotency record.
    const fingerprint = {
      state: input.state,
      outcome: input.code === undefined ? 'cancelled' : 'connected',
    }
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      fingerprint,
      async () => {
        if (input.code === undefined) {
          const result = await dependencies.connectorAuthorization!.abortCallback(
            { state: input.state },
            principal,
          )
          const body: CompleteConnectorOAuthOutput = {
            outcome: 'cancelled',
            returnUrl: appendConnectorCallbackOutcome(result.returnUrl, 'cancelled'),
          }
          return { status: 200, body }
        }
        const result = await dependencies.connectorAuthorization!.completeCallback(
          { code: input.code, state: input.state },
          principal,
        )
        const body: CompleteConnectorOAuthOutput = {
          outcome: 'connected',
          returnUrl: appendConnectorCallbackOutcome(result.returnUrl, 'connected'),
        }
        return { status: 200, body }
      },
    )
  })

  router.get('/developer/connector-installations', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const status = c.req.query('status')
    if (
      status !== undefined &&
      !['connected', 'needs-reauth', 'degraded', 'disconnected', 'conflict'].includes(status)
    ) {
      throw new PublicApiServiceError(400, 'invalid_request', 'Connector status is invalid.')
    }
    const installations = await dependencies.connectors.listConnectors(principal.workspaceId)
    const filteredInstallations = status === undefined
      ? installations
      : installations.filter((installation) => installation.status === status)
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      managementCursorScope(
        principal,
        '/developer/connector-installations',
        { status },
      ),
      filteredInstallations,
      (installation) => installation.installedAt,
    ))
  })

  router.post('/developer/connector-installations', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const input = readConnectorAuthorizationInput(await readJson(c))
    if (!dependencies.connectorAuthorization) {
      readIdempotencyKey(c.req.header('Idempotency-Key'))
      throw unavailableManagementMutation('Connector OAuth authorization')
    }
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      input,
      async (_context, idempotency) => ({
        status: 201,
        body: await dependencies.connectorAuthorization!.begin(
          principal,
          input,
          createConnectorOAuthOperationId(principal.workspaceId, idempotency),
        ),
      }),
    )
  })

  router.get('/developer/connector-installations/:installationId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const installationId = readRouteId(
      c.req.param('installationId'),
      'Connector installation ID',
    )
    const installation = (await dependencies.connectors.listConnectors(principal.workspaceId))
      .find((candidate) => candidate.id === installationId)
    if (!installation) {
      throw new PublicApiServiceError(404, 'not_found', 'Connector installation was not found.')
    }
    return c.json(installation)
  })

  router.delete('/developer/connector-installations/:installationId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const installationId = readRouteId(
      c.req.param('installationId'),
      'Connector installation ID',
    )
    if (!dependencies.connectorAuthorization) {
      readIdempotencyKey(c.req.header('Idempotency-Key'))
      throw unavailableManagementMutation('Connector provider disconnect')
    }
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { installationId },
      async () => {
        let snapshot: ConnectorLifecycleSnapshot
        try {
          snapshot = await dependencies.connectorAuthorization!.disconnect(
            principal,
            installationId,
          )
        } catch {
          throw new PublicApiServiceError(
            503,
            'temporarily_unavailable',
            'Connector disconnect did not finish. Retry the same operation to recover safely.',
            true,
          )
        }
        if (snapshot.installation.status !== 'disconnected') {
          throw new PublicApiServiceError(
            503,
            'temporarily_unavailable',
            'Connector disconnect did not reach a stable local state.',
            true,
          )
        }
        return {
          status: 200,
          body: snapshot.installation,
        }
      },
      { releaseReservationAfterCompletionFailure: true },
    )
  })

  router.post(
    '/developer/connector-installations/:installationId/reauthorize',
    async (c) => {
      const principal = await requireManagementCapability(
        c,
        dependencies,
        'canManageIntegrations',
      )
      const installationId = readRouteId(
        c.req.param('installationId'),
        'Connector installation ID',
      )
      if (!dependencies.connectorAuthorization) {
        readIdempotencyKey(c.req.header('Idempotency-Key'))
        throw unavailableManagementMutation('Connector OAuth reauthorization')
      }
      return executeManagementIdempotentJson(
        c,
        dependencies,
        principal,
        { installationId },
        async (_context, idempotency) => ({
          status: 200,
          body: await dependencies.connectorAuthorization!.reauthorize(
            principal,
            installationId,
            createConnectorOAuthOperationId(principal.workspaceId, idempotency),
          ),
        }),
      )
    },
  )

  router.get('/developer/work-items/:workItemId/external-links', async (c) => {
    const principal = await authenticateManagementRequest(c, dependencies)
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    await dependencies.workItems.authorizeExternalLink(
      toManagementCredential(principal),
      teamId,
      workItemId,
      false,
    )
    const installationId = c.req.query('installationId')
      ? readRequiredQuery(c.req.query('installationId'), 'installationId')
      : undefined
    const links = await dependencies.externalLinks.listExternalWorkItemLinks({
      workspaceId: principal.workspaceId,
      teamId,
      workItemId,
      ...(installationId ? { installationId } : {}),
    })
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      managementCursorScope(
        principal,
        '/developer/work-items/{workItemId}/external-links',
        { teamId, workItemId, installationId },
      ),
      links,
      (link) => link.createdAt,
    ))
  })

  router.post('/developer/work-items/:workItemId/external-links', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const workItemId = readRouteId(c.req.param('workItemId'), 'Work Item ID')
    const body = readExternalLinkInput(await readJson(c), true)
    await dependencies.workItems.authorizeExternalLink(
      toManagementCredential(principal),
      body.teamId,
      workItemId,
      true,
    )
    return executeManagementIdempotentJson(c, dependencies, principal, body, async (_context, idempotency) => ({
      status: 201,
      body: await createExternalLinkWithTarget(
        dependencies,
        principal.workspaceId,
        body.teamId,
        workItemId,
        body,
        idempotency,
      ),
    }))
  })

  router.get('/developer/external-links/:linkId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const link = await requireExternalWorkItemLink(
      dependencies.externalLinks,
      principal.workspaceId,
      readRouteId(c.req.param('linkId'), 'External link ID'),
    )
    await dependencies.workItems.authorizeExternalLink(
      toManagementCredential(principal),
      link.teamId,
      link.workItemId,
      false,
    )
    return c.json(link)
  })

  router.patch('/developer/external-links/:linkId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const link = await requireExternalWorkItemLink(
      dependencies.externalLinks,
      principal.workspaceId,
      readRouteId(c.req.param('linkId'), 'External link ID'),
    )
    await dependencies.workItems.authorizeExternalLink(
      toManagementCredential(principal),
      link.teamId,
      link.workItemId,
      true,
    )
    const body = readExternalLinkPatch(await readJson(c))
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      body,
      async (_context, idempotency) => ({
        status: 200,
        body: await dependencies.externalLinks.updateExternalWorkItemLink({
          workspaceId: principal.workspaceId,
          teamId: link.teamId,
          workItemId: link.workItemId,
          linkId: link.id,
          updatedByUserId: principal.userId,
          input: body,
          idempotency,
        }),
      }),
    )
  })

  router.delete('/developer/external-links/:linkId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const teamId = readRequiredQuery(c.req.query('teamId'), 'teamId')
    const workItemId = readRequiredQuery(c.req.query('workItemId'), 'workItemId')
    const linkId = readRouteId(c.req.param('linkId'), 'External link ID')
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { teamId, workItemId, linkId },
      async (_context, idempotency) => {
        const link = await requireExternalWorkItemLink(
          dependencies.externalLinks,
          principal.workspaceId,
          linkId,
        )
        if (link.teamId !== teamId || link.workItemId !== workItemId) {
          throw new PublicApiServiceError(
            404,
            'not_found',
            'External Work Item link was not found.',
          )
        }
        await dependencies.workItems.authorizeExternalLink(
          toManagementCredential(principal),
          teamId,
          workItemId,
          true,
        )
        await dependencies.externalLinks.deleteExternalWorkItemLink({
          workspaceId: principal.workspaceId,
          teamId,
          workItemId,
          linkId: link.id,
          deletedByActorId: principal.userId,
          idempotency,
        })
        return { status: 204, body: null }
      },
      {
        authorizeReplay: () =>
          dependencies.workItems.authorizeExternalLink(
            toManagementCredential(principal),
            teamId,
            workItemId,
            true,
          ),
      },
    )
  })

  router.get('/developer/sync-conflicts', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    if (!dependencies.connectorAuthorization) {
      throw unavailableManagementMutation('Sync-conflict persistence')
    }
    const status = readSyncConflictStatus(c.req.query('status'))
    return c.json(await createSignedContinuationPage(
      c,
      dependencies,
      managementCursorScope(
        principal,
        '/developer/sync-conflicts',
        { status },
      ),
      async (continuation, limit) => {
        const page = await dependencies.connectorAuthorization!.listConflicts(principal, {
          ...(status ? { status } : {}),
          ...(continuation ? { cursor: continuation } : {}),
          limit,
        })
        return {
          items: page.items,
          hasMore: page.hasMore,
          ...(page.nextCursor ? { nextContinuation: page.nextCursor } : {}),
        }
      },
      (conflict) => conflict.detectedAt,
    ))
  })

  router.post('/developer/sync-conflicts/:conflictId/resolve', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canManageIntegrations')
    const conflictId = readRouteId(c.req.param('conflictId'), 'Sync conflict ID')
    const input = readSyncConflictResolution(await readJson(c))
    if (!dependencies.connectorAuthorization) {
      readIdempotencyKey(c.req.header('Idempotency-Key'))
      throw unavailableManagementMutation('Sync-conflict resolution')
    }
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { conflictId, input },
      async () => ({
        status: 200,
        body: await dependencies.connectorAuthorization!.resolveConflict(
          principal,
          conflictId,
          input,
        ),
      }),
      {
        authorizeReplay: () => requireAuthorizedSyncConflict(
          dependencies.connectorAuthorization!,
          dependencies.externalLinks,
          dependencies.workItems,
          principal,
          conflictId,
        ),
      },
    )
  })

  router.post('/developer/imports/dry-run', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    const input = readPublicImportSourceInput(await readJson(c))
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      input,
      async () => ({
        status: 200,
        body: await dependencies.workItems.dryRunImport(principal, input),
      }),
      {
        releaseReservationAfterCompletionFailure: true,
        authorizeReplay: async () => {
          await dependencies.workItems.dryRunImport(principal, input)
        },
      },
    )
  })

  router.get('/developer/imports', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    const imports = await listAuthorizedImportJobs(
      dependencies.imports,
      dependencies.workItems,
      principal,
    )
    return c.json(createSignedKeysetPage(
      c,
      dependencies,
      managementCursorScope(principal, '/developer/imports'),
      imports,
      (job) => job.createdAt,
    ))
  })

  router.post('/developer/imports', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    const input = readPublicImportSourceInput(await readJson(c))
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      input,
      async (context) => ({
        status: 202,
        body: await dependencies.workItems.commitImport(
          principal,
          undefined,
          input,
          context,
        ),
      }),
      {
        authorizeReplay: async () => {
          await dependencies.workItems.dryRunImport(principal, input)
        },
      },
    )
  })

  router.get('/developer/imports/:jobId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    return c.json(await requireAuthorizedImportJob(
      dependencies.imports,
      dependencies.workItems,
      principal,
      readRouteId(c.req.param('jobId'), 'Import job ID'),
      false,
    ))
  })

  router.delete('/developer/imports/:jobId', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    const jobId = readRouteId(c.req.param('jobId'), 'Import job ID')
    return executeManagementIdempotentJson(
      c,
      dependencies,
      principal,
      { jobId },
      async (context) => ({
        status: 200,
        body: await dependencies.workItems.cancelImport(
          principal,
          await requireAuthorizedImportJob(
            dependencies.imports,
            dependencies.workItems,
            principal,
            jobId,
            true,
          ),
          context,
        ),
      }),
      {
        releaseReservationAfterCompletionFailure: true,
        authorizeReplay: async () => {
          await requireAuthorizedImportJob(
            dependencies.imports,
            dependencies.workItems,
            principal,
            jobId,
            true,
          )
        },
      },
    )
  })

  router.get('/developer/imports/:jobId/progress', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    const job = await requireAuthorizedImportJob(
      dependencies.imports,
      dependencies.workItems,
      principal,
      readRouteId(c.req.param('jobId'), 'Import job ID'),
      false,
    )
    return c.json(await dependencies.workItems.getImportProgress(principal, job))
  })

  router.get('/developer/imports/:jobId/report', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canImport')
    const job = await requireAuthorizedImportJob(
      dependencies.imports,
      dependencies.workItems,
      principal,
      readRouteId(c.req.param('jobId'), 'Import job ID'),
      false,
    )
    if (!job.report) {
      const pending = job.status === 'queued' ||
        job.status === 'validating' ||
        job.status === 'running'
      throw new PublicApiServiceError(
        409,
        'conflict',
        pending
          ? 'Import report is not available yet.'
          : 'This terminal import did not produce a row report.',
        pending,
      )
    }
    return c.json(job.report)
  })

  router.get('/developer/exports', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canExport')
    const format = readExportFormat(c.req.query('format'))
    const filters = readWorkItemExportFilters(c)
    return c.json(await createSignedContinuationPage(
      c,
      dependencies,
      managementCursorScope(principal, '/developer/exports', { format, ...filters }),
      (continuation, limit) =>
        dependencies.workItems.export(principal, format, continuation, limit, false, filters),
      (item) => item.updatedAt,
    ))
  })

  // The original export keeps its closed Work Item schema; this one also carries contributors and
  // acceptance criteria, which a re-import of the export needs.
  router.get('/developer/work-item-exports', async (c) => {
    const principal = await requireManagementCapability(c, dependencies, 'canExport')
    const format = readExportFormat(c.req.query('format'))
    const filters = readWorkItemExportFilters(c)
    return c.json(await createSignedContinuationPage(
      c,
      dependencies,
      managementCursorScope(principal, '/developer/work-item-exports', { format, ...filters }),
      (continuation, limit) =>
        dependencies.workItems.export(principal, format, continuation, limit, true, filters),
      (item) => item.updatedAt,
    ))
  })

  return router
}

function unavailableManagementMutation(capability: string) {
  return new PublicApiServiceError(
    503,
    'temporarily_unavailable',
    `${capability} is not available until its durable provider adapter is configured.`,
    true,
  )
}

async function listAuthorizedImportJobs(
  platform: ImportPort,
  workItems: PublicWorkItemService,
  principal: DeveloperManagementPrincipal,
) {
  const jobs = (await platform.listImportJobs(principal.workspaceId))
    .filter((job) => job.createdByUserId === principal.userId)
  const authorized: ImportJob[] = []
  for (const job of jobs) {
    try {
      await workItems.authorizeImportJob(principal, job, false)
      authorized.push(job)
    } catch (error) {
      if (
        error instanceof PublicApiServiceError &&
        (error.status === 403 || error.status === 404)
      ) {
        continue
      }
      throw error
    }
  }
  return authorized
}

async function requireAuthorizedImportJob(
  platform: ImportPort,
  workItems: PublicWorkItemService,
  principal: DeveloperManagementPrincipal,
  jobId: string,
  write: boolean,
) {
  const job = (await platform.listImportJobs(principal.workspaceId))
    .find((candidate) => candidate.id === jobId)
  if (!job || job.createdByUserId !== principal.userId) {
    throw new PublicApiServiceError(404, 'not_found', 'Import job was not found.')
  }
  try {
    await workItems.authorizeImportJob(principal, job, write)
  } catch (error) {
    if (
      error instanceof PublicApiServiceError &&
      (error.status === 403 || error.status === 404)
    ) {
      throw new PublicApiServiceError(404, 'not_found', 'Import job was not found.')
    }
    throw error
  }
  return job
}

async function requireExternalWorkItemLink(
  platform: ExternalLinkPort,
  workspaceId: string,
  linkId: string,
) {
  const link = (await platform.listExternalWorkItemLinks({ workspaceId, linkId }))[0]
  if (!link) {
    throw new PublicApiServiceError(404, 'not_found', 'External Work Item link was not found.')
  }
  return link
}

async function requireAuthorizedSyncConflict(
  connectorAuthorization: ConnectorAuthorizationService,
  platform: ExternalLinkPort,
  workItems: PublicWorkItemService,
  principal: DeveloperManagementPrincipal,
  conflictId: string,
) {
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
    const page = await connectorAuthorization.listConflicts(principal, {
      ...(cursor ? { cursor } : {}),
      limit: PUBLIC_API_MAX_PAGE_SIZE,
    })
    const conflict = page.items.find((candidate) => candidate.id === conflictId)
    if (conflict) {
      const link = await requireExternalWorkItemLink(
        platform,
        principal.workspaceId,
        conflict.externalLinkId,
      )
      if (link.workItemId !== conflict.workItemId) {
        throw new PublicApiServiceError(
          404,
          'not_found',
          'Connector sync conflict was not found.',
        )
      }
      await workItems.authorizeExternalLink(
        toManagementCredential(principal),
        link.teamId,
        conflict.workItemId,
        true,
      )
      return
    }
    if (!page.hasMore) break
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
      throw new PublicApiServiceError(
        503,
        'temporarily_unavailable',
        'Connector sync conflict authorization could not advance safely.',
        true,
      )
    }
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
  throw new PublicApiServiceError(
    404,
    'not_found',
    'Connector sync conflict was not found.',
  )
}

function toManagementCredential(
  principal: DeveloperManagementPrincipal,
): AuthenticatedDeveloperCredential {
  return {
    kind: 'oauth-token',
    workspaceId: principal.workspaceId,
    credentialId: `session:${principal.userId}`,
    subjectUserId: principal.userId,
    scopes: [
      'work-items:read',
      'work-items:write',
      'work-items:delete',
      'webhooks:read',
      'webhooks:write',
      'integrations:read',
      'integrations:write',
      'imports:read',
      'imports:write',
    ],
  }
}

async function authenticatePublicRequest(
  c: Context,
  dependencies: PublicApiDependencies,
  requiredScopes: readonly ApiScope[],
) {
  const bearer = readBearerToken(c.req.header('Authorization'))
  let credential: AuthenticatedDeveloperCredential
  if (bearer.startsWith('mk_key_')) {
    credential = await dependencies.apiKeys.authenticateApiKey({
      credential: bearer,
      requiredScopes,
    })
  } else {
    credential = await dependencies.oauthCredentials.authenticateOAuthToken({
      credential: bearer,
      requiredScopes,
    })
  }
  const rateLimit = await dependencies.rateLimits.consumeRateLimit({
    workspaceId: credential.workspaceId,
    credentialId: readCredentialPrincipalKey(credential),
    limit: PUBLIC_API_RATE_LIMIT,
    windowSeconds: 60,
  })
  c.header('X-RateLimit-Limit', String(rateLimit.limit))
  c.header('X-RateLimit-Remaining', String(rateLimit.remaining))
  c.header('X-RateLimit-Reset', rateLimit.resetAt)
  c.header('RateLimit-Limit', String(rateLimit.limit))
  c.header('RateLimit-Remaining', String(rateLimit.remaining))
  const now = dependencies.now?.() ?? new Date()
  c.header('RateLimit-Reset', String(Math.max(
    0,
    Math.ceil((Date.parse(rateLimit.resetAt) - now.getTime()) / 1_000),
  )))
  if (!rateLimit.allowed) {
    c.header('Retry-After', String(rateLimit.retryAfterSeconds ?? 1))
    throw new PublicApiServiceError(429, 'rate_limited', 'API rate limit exceeded.', true)
  }
  await validatePublicApiRequestBody(c)
  await dependencies.enforceActiveWorkspace(credential.workspaceId)
  await dependencies.requireActiveCredentialSubject?.(credential)
  return credential
}

/**
 * Enforces the public API body bound independently of commercial metering.
 * @param context - Authenticated, rate-limit-admitted request.
 * @returns Completes when the body fits the supported request limit.
 */
async function validatePublicApiRequestBody(context: Context): Promise<void> {
  const contentLength = context.req.header('Content-Length')
  if (contentLength !== undefined && /^\d+$/u.test(contentLength) &&
    Number(contentLength) > PUBLIC_API_BODY_MAX_BYTES) {
    throw publicApiBodyTooLarge()
  }
  const reader = context.req.raw.clone().body?.getReader()
  if (!reader) return
  let bodyBytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bodyBytes += chunk.value.byteLength
      if (bodyBytes > PUBLIC_API_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw publicApiBodyTooLarge()
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** Creates the stable public API response used for an oversized body. */
function publicApiBodyTooLarge(): PublicApiServiceError {
  return new PublicApiServiceError(
    413,
    'invalid_request',
    'The request body is too large.',
  )
}

async function enforceOAuthTokenRateLimit(
  c: Context,
  dependencies: PublicApiDependencies,
  credentialId: string,
  limit: number,
) {
  const rateLimit = await dependencies.rateLimits.consumeRateLimit({
    workspaceId: 'public-oauth-token',
    credentialId,
    limit,
    windowSeconds: 60,
  })
  c.header('X-RateLimit-Limit', String(rateLimit.limit))
  c.header('X-RateLimit-Remaining', String(rateLimit.remaining))
  c.header('X-RateLimit-Reset', rateLimit.resetAt)
  c.header('RateLimit-Limit', String(rateLimit.limit))
  c.header('RateLimit-Remaining', String(rateLimit.remaining))
  const now = dependencies.now?.() ?? new Date()
  c.header('RateLimit-Reset', String(Math.max(
    0,
    Math.ceil((Date.parse(rateLimit.resetAt) - now.getTime()) / 1_000),
  )))
  if (!rateLimit.allowed) {
    c.header('Retry-After', String(rateLimit.retryAfterSeconds ?? 1))
    throw new PublicApiServiceError(
      429,
      'rate_limited',
      'OAuth token endpoint rate limit exceeded.',
      true,
    )
  }
}

function digestRateLimitSubject(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function isSecretBearingRequest(method: string, pathname: string) {
  if (method !== 'POST') return false
  return pathname.endsWith('/v1/oauth/token') ||
    pathname.endsWith('/developer/api-keys') ||
    /\/developer\/api-keys\/[^/]+\/rotate$/u.test(pathname) ||
    pathname.endsWith('/developer/me/api-keys') ||
    /\/developer\/me\/api-keys\/[^/]+\/rotate$/u.test(pathname) ||
    pathname.endsWith('/developer/oauth-apps') ||
    /\/developer\/oauth-apps\/[^/]+\/rotate-secret$/u.test(pathname) ||
    pathname.endsWith('/developer/webhook-subscriptions') ||
    /\/developer\/webhook-subscriptions\/[^/]+\/rotate-secret$/u.test(pathname)
}

function setSecretResponseHeaders(c: Context) {
  c.header('Cache-Control', 'no-store')
  c.header('Pragma', 'no-cache')
}

async function authenticateManagementRequest(c: Context, dependencies: PublicApiDependencies) {
  const authorization = c.req.header('Authorization') ?? ''
  if (!authorization) {
    throw new PublicApiServiceError(401, 'authentication_required', 'Bearer token is required.')
  }
  const principal = await dependencies.authenticateManagement(authorization, c)
  const rateLimit = await dependencies.rateLimits.consumeRateLimit({
    workspaceId: principal.workspaceId,
    credentialId: `management:${principal.userId}`,
    limit: PUBLIC_API_RATE_LIMIT,
    windowSeconds: 60,
  })
  c.header('X-RateLimit-Limit', String(rateLimit.limit))
  c.header('X-RateLimit-Remaining', String(rateLimit.remaining))
  c.header('X-RateLimit-Reset', rateLimit.resetAt)
  c.header('RateLimit-Limit', String(rateLimit.limit))
  c.header('RateLimit-Remaining', String(rateLimit.remaining))
  const now = dependencies.now?.() ?? new Date()
  c.header('RateLimit-Reset', String(Math.max(
    0,
    Math.ceil((Date.parse(rateLimit.resetAt) - now.getTime()) / 1_000),
  )))
  if (!rateLimit.allowed) {
    c.header('Retry-After', String(rateLimit.retryAfterSeconds ?? 1))
    throw new PublicApiServiceError(429, 'rate_limited', 'API rate limit exceeded.', true)
  }
  return principal
}

async function requireManagementCapability(
  c: Context,
  dependencies: PublicApiDependencies,
  capability: keyof DeveloperPlatformCapabilities,
) {
  const principal = await authenticateManagementRequest(c, dependencies)
  if (
    !principal.capabilities.canManageCredentials ||
    !principal.capabilities[capability]
  ) {
    throw new PublicApiServiceError(403, 'forbidden', 'Workspace administrator access is required.')
  }
  return principal
}

/**
 * Authenticates a member and requires that they may issue personal API keys now.
 *
 * @param c - Hono request context.
 * @param dependencies - Router dependencies.
 * @returns The authenticated management principal.
 */
async function requirePersonalCredentialIssuance(
  c: Context,
  dependencies: PublicApiDependencies,
) {
  const principal = await authenticateManagementRequest(c, dependencies)
  const decision = decidePersonalCredentialIssuance(
    principal.personalCredentialEligibility ?? 'guest',
    await dependencies.apiKeys.getPersonalCredentialPolicy(principal.workspaceId),
  )
  if (!decision.canIssue) {
    throw new PublicApiServiceError(
      403,
      'forbidden',
      decision.blockedReason === 'guest'
        ? 'Guests cannot issue personal API keys.'
        : decision.blockedReason === 'missing-permission'
          ? 'Issuing personal API keys requires permission to edit work items.'
          : 'Personal API keys are disabled for this Workspace.',
    )
  }
  return principal
}

/**
 * Requires that an API key exists, belongs to the member, and was self-issued.
 *
 * @param dependencies - Router dependencies.
 * @param principal - Authenticated member.
 * @param apiKeyId - Target API key ID.
 * @returns The member's personal API key.
 */
async function requireOwnPersonalApiKey(
  dependencies: PublicApiDependencies,
  principal: DeveloperManagementPrincipal,
  apiKeyId: string,
) {
  const apiKey = (await dependencies.apiKeys.listPersonalApiKeys(
    principal.workspaceId,
    principal.userId,
  )).find((candidate) => candidate.id === apiKeyId)
  if (!apiKey) throw new PublicApiServiceError(404, 'not_found', 'API key was not found.')
  return apiKey
}

/** Idempotent mutation の reservation/replay 制御 option です。 */
type IdempotentExecutionOptions = {
  /** Receipt 保存失敗後に安全に同じ domain operation を再実行できるかどうかです。 */
  releaseReservationAfterCompletionFailure?: boolean
  /**
   * Completed receipt を返す直前に current domain authorization を再評価します。
   * 引数は receipt に保存した response body です。
   */
  authorizeReplay?: (storedBody: unknown) => Promise<void>
}

async function executeIdempotentJson(
  c: Context,
  dependencies: PublicApiDependencies,
  credential: AuthenticatedDeveloperCredential,
  body: unknown,
  operation: (
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ) => Promise<{ status: 200 | 201 | 202 | 204; body: unknown }>,
  options: IdempotentExecutionOptions = {},
) {
  return executeIdempotent(c, dependencies, {
    workspaceId: credential.workspaceId,
    credentialId: readCredentialPrincipalKey(credential),
  }, body, operation, options)
}

async function executeManagementIdempotentJson(
  c: Context,
  dependencies: PublicApiDependencies,
  principal: DeveloperManagementPrincipal,
  body: unknown,
  operation: (
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ) => Promise<{ status: 200 | 201 | 202 | 204; body: unknown }>,
  options: IdempotentExecutionOptions = {},
) {
  return executeIdempotent(c, dependencies, {
    workspaceId: principal.workspaceId,
    credentialId: `user:${principal.userId}`,
  }, body, operation, options)
}

async function executeIdempotent(
  c: Context,
  dependencies: PublicApiDependencies,
  actor: { workspaceId: string; credentialId: string },
  body: unknown,
  operation: (
    context: PublicMutationContext,
    idempotency: IdempotencyMutationToken,
  ) => Promise<{ status: 200 | 201 | 202 | 204; body: unknown }>,
  options: IdempotentExecutionOptions = {},
) {
  const idempotencyKey = readIdempotencyKey(c.req.header('Idempotency-Key'))
  const requestUrl = new URL(c.req.url)
  requestUrl.searchParams.sort()
  const canonicalTarget = `${requestUrl.pathname}${
    requestUrl.searchParams.size > 0 ? `?${requestUrl.searchParams.toString()}` : ''
  }`
  const requestFingerprint = createHash('sha256')
    .update(`${c.req.method}\n${canonicalTarget}\n${stableStringify(body)}`)
    .digest('hex')
  const reservation = await dependencies.idempotency.reserveIdempotency({
    ...actor,
    idempotencyKey,
    requestFingerprint,
  })
  if (reservation.status === 'in-progress') {
    throw new PublicApiServiceError(
      409,
      'idempotency_conflict',
      'An identical idempotent request is still in progress.',
      true,
    )
  }
  if (reservation.status === 'replay') {
    // Authorize before validating the stored response, so a caller without access learns nothing
    // about it; the callback validates whatever it reads from the body.
    await options.authorizeReplay?.(readStoredResponseBody(reservation.response))
    const replay = requireStoredResponse(reservation.response)
    c.header('Idempotency-Replayed', 'true')
    return respondIdempotent(c, replay)
  }
  const context: PublicMutationContext = {
    requestId: c.get('requestId'),
    idempotencyKey,
    ...(c.req.header('X-Correlation-Id')?.trim()
      ? { correlationId: c.req.header('X-Correlation-Id')!.trim() }
      : {}),
  }
  const idempotency: IdempotencyMutationToken = {
    credentialId: actor.credentialId,
    idempotencyKey,
    requestFingerprint,
    reservationId: reservation.reservationId,
  }
  let result: { status: 200 | 201 | 202 | 204; body: unknown }
  try {
    result = await operation(context, idempotency)
  } catch (error) {
    try {
      await dependencies.idempotency.releaseIdempotency({
        ...actor,
        idempotencyKey,
        requestFingerprint,
        reservationId: reservation.reservationId,
      })
    } catch (releaseError) {
      console.error(
        'Failed to release an idempotency reservation.',
        toSafePublicApiErrorLog(releaseError),
      )
    }
    throw error
  }
  try {
    await dependencies.idempotency.completeIdempotency({
      ...actor,
      idempotencyKey,
      requestFingerprint,
      reservationId: reservation.reservationId,
      response: result,
    })
  } catch (error) {
    if (options.releaseReservationAfterCompletionFailure) {
      try {
        await dependencies.idempotency.releaseIdempotency({
          ...actor,
          idempotencyKey,
          requestFingerprint,
          reservationId: reservation.reservationId,
        })
      } catch (releaseError) {
        console.error(
          'Failed to release an idempotency reservation after response persistence failed.',
          toSafePublicApiErrorLog(releaseError),
        )
      }
    }
    throw error
  }
  return respondIdempotent(c, result)
}

function respondIdempotent(
  c: Context,
  result: { status: 200 | 201 | 202 | 204; body: unknown },
) {
  if (result.status === 204) return c.body(null, 204)
  if (result.status === 202) return c.json(result.body, 202)
  if (result.status === 201) return c.json(result.body, 201)
  return c.json(result.body)
}

function createConnectorOAuthOperationId(
  workspaceId: string,
  idempotency: IdempotencyMutationToken,
) {
  return createHash('sha256')
    .update(
      `connector-oauth-operation-v1\0${workspaceId}\0${idempotency.credentialId}` +
      `\0${idempotency.idempotencyKey}\0${idempotency.requestFingerprint}`,
    )
    .digest('hex')
}

function toProblemResponse(c: Context, error: unknown, dependencies: PublicApiDependencies) {
  const normalized = normalizeError(error, dependencies)
  const retryAfter = c.res.headers.get('Retry-After') ??
    (normalized.status === 503 && normalized.retryable ? '5' : undefined)
  const problem: ApiProblem = {
    type: `https://docs.mukuroji.app/problems/${normalized.code}`,
    title: problemTitle(normalized.code),
    status: normalized.status,
    code: normalized.code,
    detail: normalized.message,
    instance: new URL(c.req.url).pathname,
    requestId: c.get('requestId'),
    retryable: normalized.retryable,
    ...(normalized.violations && normalized.violations.length > 0
      ? { errors: normalized.violations.map((violation) => ({ ...violation })) }
      : {}),
  }
  return new Response(JSON.stringify(problem), {
    status: normalized.status,
    headers: {
      'Content-Type': 'application/problem+json; charset=utf-8',
      'X-Request-Id': problem.requestId,
      ...(c.res.headers.get('Cache-Control')
        ? { 'Cache-Control': c.res.headers.get('Cache-Control')! }
        : {}),
      ...(c.res.headers.get('Pragma') ? { Pragma: c.res.headers.get('Pragma')! } : {}),
      ...(c.res.headers.get('Referrer-Policy')
        ? { 'Referrer-Policy': c.res.headers.get('Referrer-Policy')! }
        : {}),
      ...(retryAfter ? { 'Retry-After': retryAfter } : {}),
      ...(c.res.headers.get('X-RateLimit-Limit') ? {
        'X-RateLimit-Limit': c.res.headers.get('X-RateLimit-Limit')!,
        'X-RateLimit-Remaining': c.res.headers.get('X-RateLimit-Remaining')!,
        'X-RateLimit-Reset': c.res.headers.get('X-RateLimit-Reset')!,
        'RateLimit-Limit': c.res.headers.get('RateLimit-Limit')!,
        'RateLimit-Remaining': c.res.headers.get('RateLimit-Remaining')!,
        'RateLimit-Reset': c.res.headers.get('RateLimit-Reset')!,
      } : {}),
    },
  })
}

function normalizeError(error: unknown, dependencies: PublicApiDependencies) {
  if (error instanceof PublicApiServiceError) return error
  if (error instanceof AgentRunError) return toAgentRunProblemError(error)
  if (error instanceof UnsafeWebhookUrlError) {
    return new PublicApiServiceError(400, 'validation_failed', error.message)
  }
  if (error instanceof DeveloperPlatformError) {
    return new PublicApiServiceError(
      error.status,
      mapDeveloperPlatformProblemCode(error.status, error.code),
      error.message,
      error.status >= 500,
    )
  }
  const mapped = dependencies.mapError?.(error)
  if (mapped) return mapped
  console.error('Public API request failed.', toSafePublicApiErrorLog(error))
  return new PublicApiServiceError(500, 'internal_error', 'An unexpected error occurred.', true)
}

function mapDeveloperPlatformProblemCode(status: number, code: string): ApiProblemCode {
  if (code.includes('Idempotency')) return 'idempotency_conflict'
  if (code.includes('Scope')) return 'insufficient_scope'
  if (status === 400) return 'validation_failed'
  if (status === 401) return 'invalid_credentials'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'temporarily_unavailable'
  return 'invalid_request'
}

function problemTitle(code: ApiProblemCode) {
  return code.split('_').map((word) => `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`).join(' ')
}

function readBearerToken(authorization: string | undefined) {
  const token = (authorization ?? '').match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
  if (!token) {
    throw new PublicApiServiceError(401, 'authentication_required', 'Bearer credential is required.')
  }
  return token
}

function readOAuthCallbackValue(
  value: string | undefined,
  label: string,
  maximumLength: number,
) {
  if (
    !value ||
    value !== value.trim() ||
    value.length > maximumLength ||
    containsAsciiControl(value, false)
  ) {
    throw new PublicApiServiceError(400, 'invalid_request', `${label} is invalid.`)
  }
  return value
}

function appendConnectorCallbackOutcome(
  returnUrl: string,
  outcome: 'connected' | 'cancelled',
) {
  const base = new URL('https://mukuroji.invalid')
  const resolved = new URL(returnUrl, base)
  if (resolved.origin !== base.origin || !returnUrl.startsWith('/')) {
    throw new PublicApiServiceError(
      503,
      'temporarily_unavailable',
      'Stored connector return URL is invalid.',
      true,
    )
  }
  resolved.searchParams.set('connectorOAuth', outcome)
  return `${resolved.pathname}${resolved.search}${resolved.hash}`
}

function readIdempotencyKey(value: string | undefined) {
  const key = value?.trim() ?? ''
  if (!key || key.length > 256 || containsAsciiControl(key, false)) {
    throw new PublicApiServiceError(
      400,
      'invalid_request',
      'Idempotency-Key must contain 1 to 256 characters without control characters.',
    )
  }
  return key
}

function readRequestId(value: string | undefined) {
  const requestId = value?.trim()
  return requestId && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId) ? requestId : undefined
}

function readRouteId(value: string, label: string) {
  const result = value.trim()
  if (
    !result ||
    result !== value ||
    result.length > 256 ||
    containsAsciiControl(result, false)
  ) {
    throw new PublicApiServiceError(400, 'invalid_request', `${label} is invalid.`)
  }
  return result
}

/**
 * Reads the key route parameter. Text that cannot be a key answers the same 404 as an unused key,
 * as the contract promises, so callers cannot tell malformed text from a key they may not read.
 * @param value - Raw route parameter.
 * @returns The key text for the directory service.
 */
function readWorkItemKeyParam(value: string) {
  if (!value || value.trim() !== value || value.length > 256 || containsAsciiControl(value, false)) {
    throw new PublicApiServiceError(404, 'not_found', 'No readable Work Item has this key.')
  }
  return value
}

function readRequiredString(value: unknown, label: string) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 4_096 ||
    containsAsciiControl(value, true)
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} is required.`)
  }
  return value.trim()
}

function readOptionalString(value: unknown, label: string, maxLength = 4_096) {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    containsAsciiControl(value, true)
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} is invalid.`)
  }
  return value.trim() || undefined
}

function containsAsciiControl(value: string, allowTextWhitespace: boolean) {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (
      codePoint === 0x7f ||
      (
        codePoint < 0x20 &&
        !(allowTextWhitespace && (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d))
      )
    ) {
      return true
    }
  }
  return false
}

function readPositiveInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be a positive integer.`)
  }
  return value as number
}

function readRequiredQuery(value: string | undefined, label: string) {
  return readRouteId(value ?? '', label)
}

function readCreatePublicWorkItemRequest(value: unknown): CreatePublicWorkItemRequest {
  const body = requireRecord(value, 'Work Item body is required.')
  assertAllowedFields(body, [
    'teamId',
    'title',
    'description',
    'assignedProjectId',
    'assigneeUserId',
    'workflowStatusId',
    'customFieldValues',
    'schedule',
    'dueDate',
    'priority',
    'workItemTypeId',
    'templateId',
  ], 'Work Item body')
  const description = readOptionalString(body.description, 'description', PUBLIC_WORK_ITEM_DESCRIPTION_MAX_LENGTH)
  const templateId = body.templateId === undefined ? undefined : readIdentifier(body.templateId, 'templateId')
  if (body.schedule !== undefined && body.dueDate !== undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', 'Send schedule or dueDate, not both.')
  }
  return {
    teamId: readIdentifier(body.teamId, 'teamId'),
    title: readRequiredString(body.title, 'title'),
    assigneeUserId: readIdentifier(body.assigneeUserId, 'assigneeUserId'),
    // Without a schedule the server uses the Workspace working calendar.
    ...(body.schedule === undefined ? {} : { schedule: readPublicWorkItemSchedule(body.schedule) }),
    ...(body.dueDate === undefined ? {} : { dueDate: readIsoDate(body.dueDate, 'dueDate') }),
    // Left out, the template priority is used, else medium.
    ...(body.priority === undefined ? {} : { priority: readPriority(body.priority) }),
    ...(templateId === undefined ? {} : { templateId }),
    ...(description !== undefined ? { description } : {}),
    ...(body.assignedProjectId !== undefined
      ? { assignedProjectId: readIdentifier(body.assignedProjectId, 'assignedProjectId') }
      : {}),
    ...(body.workflowStatusId !== undefined
      ? { workflowStatusId: readIdentifier(body.workflowStatusId, 'workflowStatusId') }
      : {}),
    ...(body.workItemTypeId !== undefined
      ? { workItemTypeId: readIdentifier(body.workItemTypeId, 'workItemTypeId') }
      : {}),
    ...(body.customFieldValues !== undefined
      ? { customFieldValues: readCustomFieldValues(body.customFieldValues, false) }
      : {}),
  }
}

/**
 * Reads the shape of a replacement acceptance criteria list; the Work Item service validates the
 * IDs and limits against the stored criteria.
 *
 * @param value - Untrusted `acceptanceCriteria` value.
 * @returns The list.
 */
function readPublicAcceptanceCriteria(value: unknown): WorkItemAcceptanceCriterionInput[] {
  if (!Array.isArray(value)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'acceptanceCriteria must be an array.')
  }
  return value.map((entry, index) => {
    const criterion = requireRecord(entry, `acceptanceCriteria[${index}] must be an object.`)
    assertAllowedFields(criterion, ['id', 'text', 'satisfied', 'reconfirm'], `acceptanceCriteria[${index}]`)
    if (typeof criterion.text !== 'string') {
      throw new PublicApiServiceError(400, 'validation_failed', `acceptanceCriteria[${index}].text must be a string.`)
    }
    if (criterion.id !== undefined && typeof criterion.id !== 'string') {
      throw new PublicApiServiceError(400, 'validation_failed', `acceptanceCriteria[${index}].id must be a string.`)
    }
    if (criterion.satisfied !== undefined && typeof criterion.satisfied !== 'boolean') {
      throw new PublicApiServiceError(400, 'validation_failed', `acceptanceCriteria[${index}].satisfied must be a boolean.`)
    }
    // The Work Item service checks that a reconfirmed criterion is also marked met.
    if (criterion.reconfirm !== undefined && criterion.reconfirm !== true) {
      throw new PublicApiServiceError(400, 'validation_failed', `acceptanceCriteria[${index}].reconfirm must be true.`)
    }
    return {
      ...(criterion.id === undefined ? {} : { id: criterion.id }),
      text: criterion.text,
      ...(criterion.satisfied === undefined ? {} : { satisfied: criterion.satisfied }),
      ...(criterion.reconfirm === true ? { reconfirm: true as const } : {}),
    }
  })
}

/**
 * Reads the shape of acceptance criteria marks; the Work Item service checks the IDs against the
 * stored criteria.
 *
 * @param value - Untrusted `acceptanceCriteriaMarks` value.
 * @returns The marks.
 */
function readPublicAcceptanceCriteriaMarks(value: unknown): WorkItemAcceptanceCriterionMark[] {
  if (!Array.isArray(value)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'acceptanceCriteriaMarks must be an array.')
  }
  return value.map((entry, index) => {
    const mark = requireRecord(entry, `acceptanceCriteriaMarks[${index}] must be an object.`)
    assertAllowedFields(mark, ['id', 'satisfied'], `acceptanceCriteriaMarks[${index}]`)
    if (typeof mark.id !== 'string' || typeof mark.satisfied !== 'boolean') {
      throw new PublicApiServiceError(
        400, 'validation_failed', `acceptanceCriteriaMarks[${index}] needs a string id and a boolean satisfied.`,
      )
    }
    return { id: mark.id, satisfied: mark.satisfied }
  })
}

function readUpdatePublicWorkItemRequest(value: unknown): UpdatePublicWorkItemRequest {
  const body = requireRecord(value, 'Work Item patch is required.')
  assertAllowedFields(body, [
    'expectedRevision',
    'title',
    'description',
    'assignedProjectId',
    'assigneeUserId',
    'workflowStatusId',
    'customFieldValues',
    'schedule',
    'priority',
    'workItemTypeId',
    'typeChangeResolution',
    'acceptanceCriteria',
    'acceptanceCriteriaMarks',
    'plannedEffortMinutes',
    'remainingEffortMinutes',
    'progressPercent',
  ], 'Work Item patch')
  const result: UpdatePublicWorkItemRequest = {
    expectedRevision: readPositiveInteger(body.expectedRevision, 'expectedRevision'),
  }
  if ('title' in body) result.title = readRequiredString(body.title, 'title')
  if ('description' in body) result.description = readRequiredString(body.description, 'description')
  if ('assignedProjectId' in body) {
    result.assignedProjectId = body.assignedProjectId === null
      ? null
      : readIdentifier(body.assignedProjectId, 'assignedProjectId')
  }
  if ('assigneeUserId' in body) {
    result.assigneeUserId = readIdentifier(body.assigneeUserId, 'assigneeUserId')
  }
  if ('workflowStatusId' in body) {
    result.workflowStatusId = readIdentifier(body.workflowStatusId, 'workflowStatusId')
  }
  if ('workItemTypeId' in body) {
    result.workItemTypeId = readIdentifier(body.workItemTypeId, 'workItemTypeId')
  }
  if ('typeChangeResolution' in body) {
    result.typeChangeResolution = readPublicWorkItemTypeChangeResolution(body.typeChangeResolution)
  }
  if ('customFieldValues' in body) {
    result.customFieldValues = readCustomFieldValues(body.customFieldValues, true)
  }
  if ('schedule' in body) result.schedule = readPublicWorkItemSchedule(body.schedule)
  if ('priority' in body) result.priority = readPriority(body.priority)
  if ('acceptanceCriteria' in body) result.acceptanceCriteria = readPublicAcceptanceCriteria(body.acceptanceCriteria)
  if ('acceptanceCriteriaMarks' in body) result.acceptanceCriteriaMarks = readPublicAcceptanceCriteriaMarks(body.acceptanceCriteriaMarks)
  if ('plannedEffortMinutes' in body) {
    if ('schedule' in body) {
      throw new PublicApiServiceError(
        400, 'validation_failed', 'Send plannedEffortMinutes or schedule.plannedEffortMinutes, not both.',
      )
    }
    result.plannedEffortMinutes = body.plannedEffortMinutes === null
      ? null
      : readRequiredNonNegativeInteger(body.plannedEffortMinutes, 'plannedEffortMinutes')
  }
  if ('remainingEffortMinutes' in body) {
    result.remainingEffortMinutes = body.remainingEffortMinutes === null
      ? null
      : readRequiredNonNegativeInteger(body.remainingEffortMinutes, 'remainingEffortMinutes')
  }
  if ('progressPercent' in body) {
    result.progressPercent = body.progressPercent === null ? null : readProgressPercent(body.progressPercent)
  }
  if (Object.keys(result).length === 1) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'Work Item patch must include at least one changed field.',
    )
  }
  return result
}

/**
 * Reads a public Work Item Type change preview request.
 *
 * @param value - Untrusted JSON request body.
 * @returns A validated preview request.
 */
function readPreviewPublicWorkItemTypeChangeRequest(
  value: unknown,
): PreviewPublicWorkItemTypeChangeRequest {
  const body = requireRecord(value, 'Work Item Type preview body is required.')
  assertAllowedFields(
    body,
    ['expectedRevision', 'targetWorkItemTypeId', 'assignedProjectId'],
    'Work Item Type preview body',
  )
  return {
    expectedRevision: readPositiveInteger(body.expectedRevision, 'expectedRevision'),
    targetWorkItemTypeId: readIdentifier(body.targetWorkItemTypeId, 'targetWorkItemTypeId'),
    ...(body.assignedProjectId === undefined
      ? {}
      : {
          assignedProjectId: body.assignedProjectId === null
            ? null
            : readIdentifier(body.assignedProjectId, 'assignedProjectId'),
        }),
  }
}

function readDeletePublicWorkItemRequest(value: unknown) {
  const body = requireRecord(value, 'Delete request is required.')
  assertAllowedFields(body, ['expectedRevision'], 'Delete request')
  return {
    expectedRevision: readPositiveInteger(body.expectedRevision, 'expectedRevision'),
  }
}

/** Reads the explicit acknowledgement required for a public Work Item Type change. */
function readPublicWorkItemTypeChangeResolution(
  value: unknown,
): WorkItemTypeChangeResolution {
  const body = requireRecord(value, 'typeChangeResolution must be an object.')
  assertAllowedFields(
    body,
    ['discardCustomFieldIds', 'workflowStatusId'],
    'typeChangeResolution',
  )
  return {
    discardCustomFieldIds: readStringArray(
      body.discardCustomFieldIds,
      'typeChangeResolution.discardCustomFieldIds',
      200,
      true,
    ).map((fieldId) => readIdentifier(fieldId, 'discardCustomFieldId')),
    ...(body.workflowStatusId === undefined
      ? {}
      : { workflowStatusId: readIdentifier(body.workflowStatusId, 'workflowStatusId') }),
  }
}

function readCreateApiKeyInput(value: unknown): CreateApiKeyInput {
  const body = requireRecord(value, 'API key input is required.')
  assertAllowedFields(body, ['name', 'scopes', 'expiresAt'], 'API key input')
  return {
    name: readRequiredString(body.name, 'API key name'),
    scopes: readApiScopes(body.scopes, 'API key scopes'),
    ...(body.expiresAt !== undefined
      ? { expiresAt: readFutureTimestamp(body.expiresAt, 'API key expiry') }
      : {}),
  }
}

/**
 * Validates a personal API key request: required expiry within the maximum lifetime, member scopes only.
 *
 * @param value - Untrusted JSON body.
 * @param now - Issuance time.
 * @returns The validated input.
 */
function readCreatePersonalApiKeyInput(value: unknown, now: Date): CreatePersonalApiKeyInput {
  const body = requireRecord(value, 'API key input is required.')
  assertAllowedFields(body, ['name', 'scopes', 'expiresAt'], 'API key input')
  return {
    name: readRequiredString(body.name, 'API key name'),
    expiresAt: readPersonalApiKeyExpiry(body.expiresAt, now),
    ...(body.scopes === undefined ? {} : { scopes: readPersonalApiKeyScopes(body.scopes) }),
  }
}

/**
 * Validates a personal API key rotation request.
 *
 * @param value - Untrusted JSON body.
 * @param now - Rotation time.
 * @returns The validated input.
 */
function readRotatePersonalApiKeyInput(value: unknown, now: Date): RotatePersonalApiKeyInput {
  const body = requireRecord(value, 'API key rotation input is required.')
  assertAllowedFields(body, ['expiresAt'], 'API key rotation input')
  return { expiresAt: readPersonalApiKeyExpiry(body.expiresAt, now) }
}

/**
 * Reads a required personal API key expiry no later than the maximum lifetime.
 *
 * @param value - Untrusted expiry.
 * @param now - Issuance or rotation time.
 * @returns Normalized ISO 8601 expiry.
 */
function readPersonalApiKeyExpiry(value: unknown, now: Date) {
  const timestamp = Date.parse(readRequiredString(value, 'API key expiry'))
  if (!Number.isFinite(timestamp)) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'API key expiry must be an ISO timestamp.',
    )
  }
  const expiresAt = new Date(timestamp).toISOString()
  if (!isAllowedPersonalApiKeyExpiry(expiresAt, now)) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `API key expiry must be in the future and within ${PERSONAL_API_KEY_MAX_LIFETIME_DAYS} days.`,
    )
  }
  return expiresAt
}

/**
 * Reads a non-empty list of scopes a member may grant to a personal API key.
 *
 * @param value - Untrusted scopes.
 * @returns Unique personal scopes.
 */
function readPersonalApiKeyScopes(value: unknown): PersonalApiKeyScope[] {
  const scopes = readStringArray(value, 'API key scopes', PERSONAL_API_KEY_SCOPES.length)
  const personalScopes = scopes.filter(isPersonalApiKeyScope)
  if (personalScopes.length !== scopes.length) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'Personal API keys may only use work-items:read and work-items:write.',
    )
  }
  return personalScopes
}

/**
 * Validates a personal credential policy update.
 *
 * @param value - Untrusted JSON body.
 * @returns The validated input.
 */
function readUpdatePersonalCredentialPolicyInput(
  value: unknown,
): UpdatePersonalCredentialPolicyInput {
  const body = requireRecord(value, 'Credential policy input is required.')
  assertAllowedFields(body, ['selfIssuanceEnabled'], 'Credential policy input')
  if (typeof body.selfIssuanceEnabled !== 'boolean') {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'selfIssuanceEnabled must be a boolean.',
    )
  }
  return { selfIssuanceEnabled: body.selfIssuanceEnabled }
}

function readCreateOAuthAppInput(value: unknown): CreateOAuthAppInput {
  const body = requireRecord(value, 'OAuth app input is required.')
  assertAllowedFields(
    body,
    ['name', 'grantTypes', 'scopes', 'expiresAt'],
    'OAuth app input',
  )
  const grantTypes = readOAuthGrantTypes(body.grantTypes)
  if (grantTypes.length !== 1 || grantTypes[0] !== 'client_credentials') {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'Only the client_credentials OAuth grant type is supported.',
    )
  }
  return {
    name: readRequiredString(body.name, 'OAuth app name'),
    grantTypes,
    scopes: readApiScopes(body.scopes, 'OAuth app scopes'),
    ...(body.expiresAt === undefined
      ? {}
      : { expiresAt: readFutureTimestamp(body.expiresAt, 'OAuth app expiry') }),
  }
}

function readCreateWebhookSubscriptionInput(
  value: unknown,
): CreateWebhookSubscriptionInput {
  const body = requireRecord(value, 'Webhook input is required.')
  assertAllowedFields(body, ['name', 'url', 'teamIds', 'eventTypes', 'scopes'], 'Webhook input')
  return {
    name: readRequiredString(body.name, 'Webhook name'),
    url: readHttpsUrl(body.url, 'Webhook URL'),
    teamIds: readStringArray(body.teamIds, 'Webhook teamIds', 100)
      .map((teamId) => readIdentifier(teamId, 'Webhook Team ID')),
    eventTypes: readWebhookEventTypes(body.eventTypes),
    ...(body.scopes !== undefined
      ? { scopes: readApiScopes(body.scopes, 'Webhook scopes', true) }
      : {}),
  }
}

function readUpdateWebhookSubscriptionInput(
  value: unknown,
): UpdateWebhookSubscriptionInput {
  const body = requireRecord(value, 'Webhook subscription patch is required.')
  assertAllowedFields(
    body,
    ['name', 'url', 'eventTypes', 'scopes', 'status'],
    'Webhook subscription patch',
  )
  const result: UpdateWebhookSubscriptionInput = {}
  if ('name' in body) result.name = readRequiredString(body.name, 'Webhook name')
  if ('url' in body) result.url = readHttpsUrl(body.url, 'Webhook URL')
  if ('eventTypes' in body) result.eventTypes = readWebhookEventTypes(body.eventTypes)
  if ('scopes' in body) result.scopes = readApiScopes(body.scopes, 'Webhook scopes', true)
  if ('status' in body) {
    if (body.status !== 'active' && body.status !== 'paused' && body.status !== 'disabled') {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        'Webhook status is invalid.',
      )
    }
    result.status = body.status
  }
  requirePatchField(result, 'Webhook subscription patch')
  return result
}

function readExternalLinkInput(
  value: unknown,
  includeTeamId: true,
): ReturnType<typeof readExternalLinkFields> & { teamId: string }
function readExternalLinkInput(
  value: unknown,
  includeTeamId?: false,
): ReturnType<typeof readExternalLinkFields>
function readExternalLinkInput(value: unknown, includeTeamId = false) {
  const body = requireRecord(value, 'External link body is required.')
  assertAllowedFields(body, [
    ...(includeTeamId ? ['teamId'] : []),
    'installationId',
    'resourceType',
    'externalId',
    'externalUrl',
    'displayKey',
    'syncDirection',
  ], 'External link body')
  const fields = readExternalLinkFields(body)
  return includeTeamId
    ? { teamId: readIdentifier(body.teamId, 'teamId'), ...fields }
    : fields
}

function readExternalLinkFields(body: Record<string, unknown>) {
  const resourceType = readExternalLinkResourceType(body.resourceType)
  const syncDirection = readRequiredString(body.syncDirection, 'syncDirection')
  if (!['inbound', 'outbound', 'bidirectional', 'none'].includes(syncDirection)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'syncDirection is invalid.')
  }
  // Mukuroji creates the event of a calendar link (ADR 0089). It finds its events by a private
  // property, so an existing event linked by ID would never sync.
  const createsResource = resourceType === 'calendar-event'
  if (createsResource && (body.externalId !== undefined || body.externalUrl !== undefined)) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'Omit externalId and externalUrl for calendar-event; Mukuroji creates the event.',
    )
  }
  return {
    installationId: readIdentifier(body.installationId, 'installationId'),
    resourceType,
    ...(createsResource
      ? {}
      : {
          externalId: readExternalId(body.externalId),
          externalUrl: readHttpsUrl(body.externalUrl, 'externalUrl'),
        }),
    ...(body.displayKey !== undefined
      ? { displayKey: readRequiredString(body.displayKey, 'displayKey') }
      : {}),
    syncDirection: syncDirection as 'inbound' | 'outbound' | 'bidirectional' | 'none',
  }
}

/**
 * Validates the resource type of a new link.
 *
 * @param value - Untrusted `resourceType`.
 * @returns A linkable resource type.
 */
function readExternalLinkResourceType(
  value: unknown,
): 'issue' | 'merge-request' | 'commit' | 'deploy' | 'calendar-event' {
  const resourceType = readRequiredString(value, 'resourceType')
  if (
    resourceType === 'issue' ||
    resourceType === 'merge-request' ||
    resourceType === 'commit' ||
    resourceType === 'deploy' ||
    resourceType === 'calendar-event'
  ) return resourceType
  throw new PublicApiServiceError(400, 'validation_failed', 'resourceType is invalid.')
}

/**
 * Creates an external link, first creating its provider resource when the request names none,
 * and records that resource as the link's first synchronized state.
 *
 * @param dependencies - Router dependencies.
 * @param workspaceId - Workspace of the request.
 * @param teamId - Team of the Work Item.
 * @param workItemId - Work Item.
 * @param body - Validated link fields.
 * @param idempotency - Request idempotency token.
 * @returns The created link.
 */
async function createExternalLinkWithTarget<
  TBody extends ReturnType<typeof readExternalLinkFields>,
>(
  dependencies: PublicApiDependencies,
  workspaceId: string,
  teamId: string,
  workItemId: string,
  body: TBody,
  idempotency: IdempotencyMutationToken,
) {
  const target = await resolveExternalLinkTarget(dependencies, workspaceId, teamId, workItemId, body, idempotency)
  const link = await dependencies.externalLinks.createExternalWorkItemLink({
    workspaceId,
    input: { ...target.fields, teamId, workItemId },
  })
  const initialize = dependencies.connectorAuthorization?.initializeLinkedResourceSync
  if (target.baseline && initialize) {
    await initialize.call(dependencies.connectorAuthorization, {
      workspaceId,
      link,
      baseline: target.baseline,
    })
  }
  return link
}

/**
 * Returns the provider resource a new link points to, creating the calendar event first when the
 * request leaves it out.
 *
 * @param dependencies - Router dependencies.
 * @param workspaceId - Workspace of the request.
 * @param teamId - Team of the Work Item.
 * @param workItemId - Work Item.
 * @param body - Validated link fields.
 * @param idempotency - Request idempotency token; it makes the provider create idempotent.
 * @returns The link fields with the resource ID and URL, and the first synchronized state of a
 * resource created here.
 */
async function resolveExternalLinkTarget<
  TBody extends ReturnType<typeof readExternalLinkFields>,
>(
  dependencies: PublicApiDependencies,
  workspaceId: string,
  teamId: string,
  workItemId: string,
  body: TBody,
  idempotency: IdempotencyMutationToken,
) {
  const { externalId, externalUrl, ...rest } = body
  if (externalId !== undefined && externalUrl !== undefined) {
    return { fields: { ...rest, externalId, externalUrl }, baseline: undefined }
  }
  if (body.resourceType !== 'calendar-event') {
    throw new PublicApiServiceError(400, 'validation_failed', 'externalId and externalUrl are required.')
  }
  const create = dependencies.connectorAuthorization?.createLinkedResource
  if (!create) {
    throw new PublicApiServiceError(
      503,
      'temporarily_unavailable',
      'Calendar connectors are not configured.',
      true,
    )
  }
  const resource = await create.call(dependencies.connectorAuthorization, {
    workspaceId,
    installationId: body.installationId,
    teamId,
    workItemId,
    resourceType: 'calendar-event',
    // Idempotency reservations are scoped by credential, so the provider operation is too: two
    // credentials sending the same key create separate events. The credential ID is not a secret.
    operationId: createHash('sha256')
      .update(
        `connector-linked-resource-v2\0${workspaceId}\0${teamId}\0${workItemId}` +
        `\0${body.installationId}\0${idempotency.credentialId}` +
        `\0${idempotency.idempotencyKey}\0${idempotency.requestFingerprint}`,
      )
      .digest('hex'),
  })
  return {
    fields: {
      ...rest,
      // Provider IDs, such as Microsoft Graph's, use characters a client-sent ID may not; the link
      // store still bounds their length and characters.
      externalId: resource.externalId,
      externalUrl: readHttpsUrl(resource.externalUrl, 'externalUrl'),
    },
    baseline: resource.baseline,
  }
}

function readExternalLinkPatch(value: unknown) {
  const body = requireRecord(value, 'External link patch is required.')
  assertAllowedFields(body, ['syncDirection'], 'External link patch')
  const syncDirection = readRequiredString(body.syncDirection, 'syncDirection')
  if (!['inbound', 'outbound', 'bidirectional', 'none'].includes(syncDirection)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'syncDirection is invalid.')
  }
  return {
    syncDirection: syncDirection as 'inbound' | 'outbound' | 'bidirectional' | 'none',
  }
}

function readConnectorProvider(value: unknown): ConnectorProvider {
  const provider = readIdentifier(value, 'Connector provider')
  const providers = new Set<ConnectorProvider>([
    'github',
    'gitlab',
    'slack',
    'microsoft-teams',
    'gmail',
    'outlook',
    'google-calendar',
    'outlook-calendar',
    'google-drive',
    'onedrive',
    'dropbox',
  ])
  if (!providers.has(provider as ConnectorProvider)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'Connector provider is invalid.')
  }
  return provider as ConnectorProvider
}

/**
 * Validates the Web app's request to complete a connector OAuth flow.
 *
 * @param value - Parsed JSON request body.
 * @returns The signed state with exactly one of an authorization code or a cancellation marker.
 */
function readCompleteConnectorOAuthInput(value: unknown): CompleteConnectorOAuthInput {
  const body = requireRecord(value, 'Connector OAuth completion input is required.')
  assertAllowedFields(
    body,
    ['state', 'code', 'cancelled'],
    'Connector OAuth completion input',
  )
  const state = readOAuthCompletionValue(body.state, 'OAuth state', 2_048)
  if (body.cancelled !== undefined) {
    if (body.cancelled !== true || body.code !== undefined) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        'Specify either an OAuth authorization code or cancelled: true.',
      )
    }
    return { state, cancelled: true }
  }
  return {
    state,
    code: readOAuthCompletionValue(body.code, 'OAuth authorization code', 8_192),
  }
}

/**
 * Reads one OAuth callback value forwarded by the Web app.
 *
 * @param value - Untrusted JSON value.
 * @param label - Field label used in the validation error.
 * @param maximumLength - Largest accepted length.
 * @returns The validated value.
 */
function readOAuthCompletionValue(value: unknown, label: string, maximumLength: number) {
  if (typeof value !== 'string') {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} is invalid.`)
  }
  return readOAuthCallbackValue(value, label, maximumLength)
}

function readConnectorAuthorizationInput(value: unknown): CreateConnectorInstallationInput {
  const body = requireRecord(value, 'Connector authorization input is required.')
  assertAllowedFields(
    body,
    ['provider', 'name', 'scopes', 'returnUrl'],
    'Connector authorization input',
  )
  return {
    provider: readConnectorProvider(body.provider),
    name: readRequiredString(body.name, 'Connector name'),
    scopes: readStringArray(body.scopes, 'Connector scopes', 100, true),
    returnUrl: readApplicationRelativeUrl(body.returnUrl, 'Connector returnUrl'),
  }
}

function readSyncConflictResolution(value: unknown): ResolveWorkItemSyncConflictInput {
  const body = requireRecord(value, 'Sync-conflict resolution is required.')
  assertAllowedFields(body, ['resolution', 'mergedValues'], 'Sync-conflict resolution')
  const resolution = readRequiredString(body.resolution, 'Sync-conflict resolution')
  if (!['use-local', 'use-external', 'merge', 'ignore'].includes(resolution)) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'Sync-conflict resolution is invalid.',
    )
  }
  const mergedValues = resolution === 'merge'
    ? requireRecord(body.mergedValues, 'mergedValues is required for merge resolution.')
    : undefined
  if (resolution !== 'merge' && body.mergedValues !== undefined) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'mergedValues is only valid for merge resolution.',
    )
  }
  return {
    resolution: resolution as ResolveWorkItemSyncConflictInput['resolution'],
    ...(mergedValues === undefined ? {} : { mergedValues }),
  }
}

function readSyncConflictStatus(value: string | undefined) {
  if (value === undefined) return undefined
  if (value === 'open' || value === 'resolved' || value === 'ignored') return value
  throw new PublicApiServiceError(400, 'invalid_request', 'Sync conflict status is invalid.')
}

function readPublicImportSourceInput(value: unknown): PublicImportSourceInput {
  const body = requireRecord(value, 'Import source is required.')
  assertAllowedFields(body, [
    'format',
    'source',
    'teamId',
    'assignedProjectId',
    'mapping',
  ], 'Import source')
  const format = body.format
  if (format !== 'csv' && format !== 'json') {
    throw new PublicApiServiceError(400, 'validation_failed', 'Import format is invalid.')
  }
  const sourceBody = requireRecord(body.source, 'Import source file is required.')
  assertAllowedFields(
    sourceBody,
    ['fileName', 'mediaType', 'content'],
    'Import source file',
  )
  const expectedMediaType = format === 'csv' ? 'text/csv' : 'application/json'
  if (sourceBody.mediaType !== expectedMediaType) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `Import source mediaType must be ${expectedMediaType} for ${format}.`,
    )
  }
  if (!Array.isArray(body.mapping) || body.mapping.length === 0 || body.mapping.length > WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `Import mapping must contain between 1 and ${WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES} fields.`,
    )
  }
  const sourceFields = new Set<string>()
  const targetFields = new Set<string>()
  const mapping = body.mapping.map((value, index) => {
    const field = requireRecord(value, `Import mapping ${index + 1} is invalid.`)
    assertAllowedFields(
      field,
      ['sourceField', 'targetField', 'transform', 'required', 'defaultValue'],
      `Import mapping ${index + 1}`,
    )
    const sourceField = readRequiredString(field.sourceField, 'Import sourceField')
    const targetField = readRequiredString(field.targetField, 'Import targetField')
    // Bounds the mapping, which travels beside the source in the same Lambda payload.
    if (sourceField.length > WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH || targetField.length > WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        `Import mapping ${index + 1} fields must be at most ${WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH} characters.`,
      )
    }
    if (sourceFields.has(sourceField) || targetFields.has(targetField)) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        'Import source and target fields must be unique.',
      )
    }
    sourceFields.add(sourceField)
    targetFields.add(targetField)
    const transform = field.transform === undefined
      ? undefined
      : readImportTransform(field.transform)
    if (field.required !== undefined && typeof field.required !== 'boolean') {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        `Import mapping ${index + 1} required must be a boolean.`,
      )
    }
    return {
      sourceField,
      targetField,
      ...(transform ? { transform } : {}),
      ...(field.required === undefined ? {} : { required: field.required }),
      ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
    }
  })
  return {
    format,
    source: {
      fileName: readImportFileName(sourceBody.fileName),
      mediaType: expectedMediaType,
      content: readImportContent(sourceBody.content),
    },
    teamId: readIdentifier(body.teamId, 'Import teamId'),
    ...(body.assignedProjectId !== undefined
      ? { assignedProjectId: readIdentifier(body.assignedProjectId, 'assignedProjectId') }
      : {}),
    mapping,
  }
}

function readExportFormat(value: string | undefined) {
  if (value === 'csv' || value === undefined) return 'csv' as const
  if (value === 'json') return 'json' as const
  throw new PublicApiServiceError(400, 'invalid_request', 'Export format must be csv or json.')
}

function readImportTransform(value: unknown): NonNullable<ImportFieldMapping['transform']> {
  if (
    value === 'none' ||
    value === 'trim' ||
    value === 'lowercase' ||
    value === 'uppercase' ||
    value === 'parse-date' ||
    value === 'parse-number' ||
    value === 'split-comma'
  ) {
    return value
  }
  throw new PublicApiServiceError(400, 'validation_failed', 'Import transform is invalid.')
}

function readImportFileName(value: unknown) {
  const fileName = readRequiredString(value, 'Import fileName')
  if (
    fileName.length > 255 ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('/') ||
    fileName.includes('\\')
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', 'Import fileName is invalid.')
  }
  return fileName
}

/**
 * Reads the import source text from a request body.
 *
 * The size is counted with `measureWorkItemImportContentBytes`, after the escaping the request
 * body and the Lambda event add, so that the request stays within the 6 MB synchronous Lambda
 * payload.
 *
 * @param value - `source.content` from the request body.
 * @returns The source text.
 * @throws PublicApiServiceError when the text is empty, too large, or contains NUL.
 */
function readImportContent(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    measureWorkItemImportContentBytes(value) > WORK_ITEM_IMPORT_MAX_BYTES ||
    value.includes('\u0000')
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `Import content must contain between 1 byte and ${WORK_ITEM_IMPORT_MAX_BYTES / (1024 * 1024)} MiB of UTF-8 text, counted after JSON string escaping in the request and the event.`,
    )
  }
  return value
}

function readIdentifier(value: unknown, label: string) {
  const identifier = readRequiredString(value, label)
  if (
    identifier.length > 256 ||
    !/^[\p{Letter}\p{Number}][\p{Letter}\p{Number}._:/@+-]*$/u.test(identifier)
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} is invalid.`)
  }
  return identifier
}

/**
 * Reads the provider ID of an external resource. It follows the identifier rules and also allows
 * `#`, which provider IDs such as a GitHub issue's `owner/repository#number` use.
 *
 * @param value - Untrusted value.
 * @returns The external ID.
 */
function readExternalId(value: unknown) {
  const identifier = readRequiredString(value, 'externalId')
  if (
    identifier.length > 256 ||
    !/^[\p{Letter}\p{Number}][\p{Letter}\p{Number}._:/@+#-]*$/u.test(identifier)
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', 'externalId is invalid.')
  }
  return identifier
}

function readIsoDate(value: unknown, label: string) {
  if (typeof value !== 'string') {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be an ISO date.`)
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  const parsed = match ? new Date(`${value}T00:00:00.000Z`) : undefined
  if (
    !match ||
    !parsed ||
    Number(match[1]) < WORK_ITEM_SCHEDULE_MIN_YEAR ||
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== Number(match[1]) ||
    parsed.getUTCMonth() + 1 !== Number(match[2]) ||
    parsed.getUTCDate() !== Number(match[3])
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be an ISO date.`)
  }
  return value
}

/** Reads an explicit canonical Work Item schedule from a public request. */
function readPublicWorkItemSchedule(value: unknown): WorkItemSchedule {
  const schedule = requireRecord(value, 'schedule must be an object.')
  const calendarPolicy = readPublicWorkItemScheduleCalendarPolicy(schedule.calendarPolicy)
  const plannedEffortMinutes = readOptionalNonNegativeInteger(
    schedule.plannedEffortMinutes,
    'schedule.plannedEffortMinutes',
  )
  const effort = plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes }

  if (schedule.mode === 'unscheduled') {
    assertAllowedFields(
      schedule,
      ['mode', 'calendarPolicy', 'plannedEffortMinutes'],
      'schedule',
    )
    return { calendarPolicy, mode: 'unscheduled', ...effort }
  }
  if (schedule.mode === 'due-date') {
    assertAllowedFields(
      schedule,
      ['mode', 'calendarPolicy', 'plannedEffortMinutes', 'dueDate'],
      'schedule',
    )
    return {
      calendarPolicy,
      dueDate: readIsoDate(schedule.dueDate, 'schedule.dueDate'),
      mode: 'due-date',
      ...effort,
    }
  }
  if (schedule.mode === 'date-range') {
    assertAllowedFields(
      schedule,
      ['mode', 'calendarPolicy', 'plannedEffortMinutes', 'startDate', 'endDate', 'durationDays'],
      'schedule',
    )
    const durationDays = readPositiveInteger(schedule.durationDays, 'schedule.durationDays')
    if (durationDays > WORK_ITEM_SCHEDULE_MAX_DATE_SPAN_DAYS) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        `schedule.durationDays cannot exceed ${WORK_ITEM_SCHEDULE_MAX_DATE_SPAN_DAYS}.`,
      )
    }
    return {
      calendarPolicy,
      durationDays,
      endDate: readIsoDate(schedule.endDate, 'schedule.endDate'),
      mode: 'date-range',
      startDate: readIsoDate(schedule.startDate, 'schedule.startDate'),
      ...effort,
    }
  }
  if (schedule.mode === 'milestone') {
    assertAllowedFields(
      schedule,
      ['mode', 'calendarPolicy', 'plannedEffortMinutes', 'startDate', 'endDate', 'durationDays'],
      'schedule',
    )
    if (schedule.durationDays !== 0) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        'schedule.durationDays must be zero for a milestone.',
      )
    }
    return {
      calendarPolicy,
      durationDays: 0,
      endDate: readIsoDate(schedule.endDate, 'schedule.endDate'),
      mode: 'milestone',
      startDate: readIsoDate(schedule.startDate, 'schedule.startDate'),
      ...effort,
    }
  }
  throw new PublicApiServiceError(
    400,
    'validation_failed',
    'schedule.mode is invalid.',
  )
}

/** Reads a complete calendar policy from a public Work Item schedule. */
function readPublicWorkItemScheduleCalendarPolicy(
  value: unknown,
): WorkItemScheduleCalendarPolicy {
  const policy = requireRecord(value, 'schedule.calendarPolicy must be an object.')
  assertAllowedFields(
    policy,
    ['timeZone', 'workingWeekdays', 'holidays'],
    'schedule.calendarPolicy',
  )
  const timeZone = readRequiredString(policy.timeZone, 'schedule.calendarPolicy.timeZone')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0)
  } catch {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'schedule.calendarPolicy.timeZone must be an IANA timezone.',
    )
  }
  if (
    !Array.isArray(policy.workingWeekdays) ||
    policy.workingWeekdays.length === 0 ||
    policy.workingWeekdays.length > 7
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'schedule.calendarPolicy.workingWeekdays must contain between one and seven entries.',
    )
  }
  const workingWeekdays = policy.workingWeekdays.map(readPublicWorkItemScheduleWeekday)
  if (new Set(workingWeekdays).size !== workingWeekdays.length) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'schedule.calendarPolicy.workingWeekdays must not contain duplicates.',
    )
  }
  if (!Array.isArray(policy.holidays)) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'schedule.calendarPolicy.holidays must be an array.',
    )
  }
  if (policy.holidays.length > WORK_ITEM_SCHEDULE_MAX_HOLIDAYS) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `schedule.calendarPolicy.holidays cannot contain more than ${WORK_ITEM_SCHEDULE_MAX_HOLIDAYS} entries.`,
    )
  }
  const holidays = policy.holidays.map((holiday) =>
    readIsoDate(holiday, 'schedule.calendarPolicy.holidays'))
  if (new Set(holidays).size !== holidays.length) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'schedule.calendarPolicy.holidays must not contain duplicates.',
    )
  }
  return { holidays, timeZone, workingWeekdays }
}

/** Reads one supported schedule weekday. */
function readPublicWorkItemScheduleWeekday(value: unknown): WorkItemScheduleWeekday {
  if (
    value === 'monday' ||
    value === 'tuesday' ||
    value === 'wednesday' ||
    value === 'thursday' ||
    value === 'friday' ||
    value === 'saturday' ||
    value === 'sunday'
  ) {
    return value
  }
  throw new PublicApiServiceError(
    400,
    'validation_failed',
    'schedule.calendarPolicy.workingWeekdays contains an invalid weekday.',
  )
}

/** Reads an optional non-negative integer from a public request. */
/**
 * Reads a required non-negative safe integer.
 *
 * @param value - Untrusted value.
 * @param label - Field name used in the validation message.
 * @returns The integer.
 */
function readRequiredNonNegativeInteger(value: unknown, label: string): number {
  const result = readOptionalNonNegativeInteger(value, label)
  if (result === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be a non-negative integer.`)
  }
  return result
}

/**
 * Reads a manually recorded progress percentage.
 *
 * @param value - Untrusted value.
 * @returns An integer from 0 to 100.
 */
function readProgressPercent(value: unknown): number {
  if (!isWorkItemProgressPercent(value)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'progressPercent must be an integer from 0 to 100.')
  }
  return value
}

function readOptionalNonNegativeInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `${label} must be a non-negative integer.`,
    )
  }
  return value
}

function readIsoTimestamp(value: unknown, label: string) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T/u.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `${label} must be an ISO timestamp.`,
    )
  }
  return new Date(value).toISOString()
}

function readPriority(value: unknown) {
  if (value === 'high' || value === 'medium' || value === 'low') return value
  throw new PublicApiServiceError(
    400,
    'validation_failed',
    'priority must be high, medium, or low.',
  )
}

function readCustomFieldValues(
  value: unknown,
  nullable: false,
): NonNullable<CreatePublicWorkItemRequest['customFieldValues']>
function readCustomFieldValues(
  value: unknown,
  nullable: true,
): NonNullable<UpdatePublicWorkItemRequest['customFieldValues']>
function readCustomFieldValues(value: unknown, nullable: boolean) {
  const record = requireRecord(value, 'customFieldValues must be an object.')
  if (Object.keys(record).length > 200) {
    throw new PublicApiServiceError(400, 'validation_failed', 'Too many custom field values.')
  }
  const result: Record<string, string | number | boolean | string[] | null> = {}
  for (const [fieldId, fieldValue] of Object.entries(record)) {
    readIdentifier(fieldId, 'Custom field ID')
    if (fieldValue === null && nullable) {
      result[fieldId] = null
      continue
    }
    if (
      typeof fieldValue !== 'string' &&
      typeof fieldValue !== 'number' &&
      typeof fieldValue !== 'boolean' &&
      !(Array.isArray(fieldValue) &&
        fieldValue.length <= 100 &&
        fieldValue.every((entry) => typeof entry === 'string'))
    ) {
      throw new PublicApiServiceError(
        400,
        'validation_failed',
        `Custom field "${fieldId}" has an invalid value.`,
      )
    }
    result[fieldId] = fieldValue
  }
  return result as NonNullable<UpdatePublicWorkItemRequest['customFieldValues']>
}

function readApiScopes(value: unknown, label: string, allowEmpty = false): ApiScope[] {
  const scopes = readStringArray(value, label, 20, allowEmpty)
  const allowed = new Set<ApiScope>([
    'work-items:read',
    'work-items:write',
    'work-items:delete',
    'webhooks:read',
    'webhooks:write',
    'integrations:read',
    'integrations:write',
    'imports:read',
    'imports:write',
  ])
  if (!scopes.every((scope) => allowed.has(scope as ApiScope))) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} contains an invalid scope.`)
  }
  return scopes as ApiScope[]
}

function readOAuthGrantTypes(
  value: unknown,
  allowEmpty = false,
): CreateOAuthAppInput['grantTypes'] {
  const grantTypes = readStringArray(value, 'OAuth grantTypes', 3, allowEmpty)
  if (!grantTypes.every((grantType) => grantType === 'client_credentials')) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'OAuth grantTypes contains an invalid grant type.',
    )
  }
  return grantTypes as CreateOAuthAppInput['grantTypes']
}

function readWebhookEventTypes(
  value: unknown,
): CreateWebhookSubscriptionInput['eventTypes'] {
  const eventTypes = readStringArray(value, 'Webhook eventTypes', 20)
  if (!eventTypes.every(isWebhookEventType)) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      'Webhook eventTypes contains an unsupported event.',
    )
  }
  return eventTypes
}

function readStringArray(
  value: unknown,
  label: string,
  maximum: number,
  allowEmpty = false,
) {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.length > maximum
  ) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} is invalid.`)
  }
  const values = value.map((entry) => readRequiredString(entry, label))
  if (new Set(values).size !== values.length) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be unique.`)
  }
  return values
}

function readApplicationRelativeUrl(value: unknown, label: string) {
  const path = readRequiredString(value, label)
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    /[\r\n]/u.test(path)
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `${label} must be an application-relative path.`,
    )
  }
  return path
}

function readHttpsUrl(value: unknown, label: string) {
  const text = readRequiredString(value, label)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} is invalid.`)
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be a safe HTTPS URL.`)
  }
  return url.toString()
}

function readFutureTimestamp(value: unknown, label: string) {
  const text = readRequiredString(value, label)
  const timestamp = Date.parse(text)
  if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `${label} must be a future ISO timestamp.`,
    )
  }
  return new Date(timestamp).toISOString()
}

function requirePatchField(value: Record<string, unknown>, label: string) {
  if (Object.keys(value).length === 0) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `${label} must include at least one changed field.`,
    )
  }
}

function assertAllowedFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
) {
  const allowedFields = new Set(allowed)
  const unknownField = Object.keys(value).find((field) => !allowedFields.has(field))
  if (unknownField !== undefined) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `${label} contains unknown field "${unknownField}".`,
    )
  }
}

function readPageLimit(value: string | undefined) {
  if (value === undefined) return PUBLIC_API_DEFAULT_PAGE_SIZE
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PUBLIC_API_MAX_PAGE_SIZE) {
    throw new PublicApiServiceError(
      400,
      'invalid_request',
      `limit must be between 1 and ${PUBLIC_API_MAX_PAGE_SIZE}.`,
    )
  }
  return limit
}

function readWorkItemFilters(c: Context) {
  const query = c.req.query('query')
  return {
    teamId: readRequiredQuery(c.req.query('teamId'), 'teamId'),
    ...readWorkItemFieldFilters(c),
    ...(query === undefined ? {} : { query: readWorkItemTitleQuery(query) }),
  }
}

/**
 * Reads the title keyword of a Work Item list. Blank text, control characters, and overlong
 * keywords are rejected rather than ignored, so a client never mistakes an unfiltered page for
 * search results.
 *
 * @param value - Untrusted `query` parameter.
 * @returns The trimmed keyword.
 */
function readWorkItemTitleQuery(value: string): string {
  const query = value.trim()
  if (
    query.length === 0 ||
    query.length > WORK_ITEM_TITLE_QUERY_MAX_LENGTH ||
    /\p{Cc}/u.test(query)
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `query must be 1 to ${WORK_ITEM_TITLE_QUERY_MAX_LENGTH} characters without control characters.`,
    )
  }
  return query
}

/**
 * Reads the Project, assignee, status, type, and update-time filters of a Work Item list.
 *
 * @param c - Request context.
 * @returns The filters that the query names.
 */
function readWorkItemFieldFilters(c: Context) {
  const assignedProjectId = c.req.query('assignedProjectId')
  const assigneeUserId = c.req.query('assigneeUserId')
  const workflowStatusId = c.req.query('workflowStatusId')
  const workItemTypeId = c.req.query('workItemTypeId')
  const updatedAfter = c.req.query('updatedAfter')
  return {
    ...(assignedProjectId
      ? { assignedProjectId: readIdentifier(assignedProjectId, 'assignedProjectId') }
      : {}),
    ...(assigneeUserId
      ? { assigneeUserId: readIdentifier(assigneeUserId, 'assigneeUserId') }
      : {}),
    ...(workflowStatusId
      ? { workflowStatusId: readIdentifier(workflowStatusId, 'workflowStatusId') }
      : {}),
    ...(workItemTypeId
      ? { workItemTypeId: readIdentifier(workItemTypeId, 'workItemTypeId') }
      : {}),
    ...(updatedAfter
      ? { updatedAfter: readIsoTimestamp(updatedAfter, 'updatedAfter') }
      : {}),
  }
}

/**
 * Reads the optional Team, Project, and field filters of a Work Item export.
 *
 * @param c - Request context.
 * @returns The filters that the query names.
 */
function readWorkItemExportFilters(c: Context): PublicWorkItemExportFilters {
  const teamId = c.req.query('teamId')
  return {
    ...(teamId !== undefined ? { teamId: readIdentifier(teamId, 'teamId') } : {}),
    ...readWorkItemFieldFilters(c),
  }
}

async function readJson(c: Context) {
  try {
    return await c.req.json<unknown>()
  } catch {
    throw new PublicApiServiceError(400, 'invalid_request', 'Request body must be valid JSON.')
  }
}

async function readOAuthTokenInput(c: Context) {
  const contentType = c.req.header('Content-Type') ?? ''
  if (!contentType.includes('application/x-www-form-urlencoded')) {
    throw new PublicApiServiceError(
      415,
      'invalid_request',
      'OAuth token requests must use application/x-www-form-urlencoded.',
    )
  }
  const params = new URLSearchParams(await c.req.text())
  const body = Object.fromEntries(params.entries())
  assertAllowedFields(
    body,
    ['grant_type', 'client_id', 'client_secret', 'scope'],
    'OAuth token input',
  )
  const scope = typeof body.scope === 'string' ? body.scope.split(/\s+/).filter(Boolean) : []
  return {
    grantType: readRequiredString(body.grant_type, 'grant_type'),
    clientId: readRequiredString(body.client_id, 'client_id'),
    clientSecret: readRequiredString(body.client_secret, 'client_secret'),
    scopes: readApiScopes(scope, 'OAuth scopes', true),
  }
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new PublicApiServiceError(400, 'invalid_request', message)
  }
  return value
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function createFilterFingerprint(filters: Record<string, string | number | undefined>) {
  return createHash('sha256').update(stableStringify(filters)).digest('base64url')
}

function requireResourceCreator<T extends { createdByUserId: string }>(
  resource: T | undefined,
  actorUserId: string,
  label: string,
) {
  if (!resource) {
    throw new PublicApiServiceError(404, 'not_found', `${label} was not found.`)
  }
  if (resource.createdByUserId !== actorUserId) {
    throw new PublicApiServiceError(
      403,
      'forbidden',
      `Only the ${label} creator can perform this operation.`,
    )
  }
  return resource
}

async function requireWebhookSubscriptionCreator(
  platform: WebhookSubscriptionPort,
  principal: DeveloperManagementPrincipal,
  subscriptionId: string,
) {
  const subscription = (await platform.listWebhookSubscriptions(principal.workspaceId))
    .find((candidate) => candidate.id === subscriptionId)
  return requireResourceCreator(
    subscription,
    principal.userId,
    'Webhook subscription',
  )
}

function managementCursorScope(
  principal: DeveloperManagementPrincipal,
  resource: string,
  filters: Record<string, string | number | undefined> = {},
) {
  return {
    workspaceId: principal.workspaceId,
    actorId: `management:${principal.userId}`,
    resource,
    filters,
  }
}

function createSignedKeysetPage<T extends { id: string }>(
  c: Context,
  dependencies: PublicApiDependencies,
  scope: {
    workspaceId: string
    actorId: string
    resource: string
    filters: Record<string, string | number | undefined>
  },
  values: readonly T[],
  getTimestamp: (value: T) => string,
) {
  const limit = readPageLimit(c.req.query('limit'))
  const fingerprint = createFilterFingerprint(scope.filters)
  const cursor = c.req.query('cursor')
    ? readCursor(c.req.query('cursor')!, dependencies.cursorSecret, {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        resource: scope.resource,
        fingerprint,
        limit,
        kind: 'keyset',
      }, dependencies.now?.() ?? new Date())
    : undefined
  const ordered = [...values].sort((left, right) =>
    getTimestamp(right).localeCompare(getTimestamp(left)) ||
    right.id.localeCompare(left.id)
  )
  const eligible = cursor
    ? ordered.filter((value) =>
        getTimestamp(value).localeCompare(cursor.positionTimestamp!) < 0 ||
        (
          getTimestamp(value) === cursor.positionTimestamp &&
          value.id.localeCompare(cursor.positionId!) < 0
        )
      )
    : ordered
  const items = eligible.slice(0, limit)
  const hasMore = items.length < eligible.length
  const lastItem = items.at(-1)
  return {
    items,
    hasMore,
    ...(hasMore && lastItem
      ? {
          nextCursor: createCursor(dependencies.cursorSecret, {
            version: 3,
            kind: 'keyset',
            workspaceId: scope.workspaceId,
            actorId: scope.actorId,
            resource: scope.resource,
            fingerprint,
            limit,
            positionTimestamp: getTimestamp(lastItem),
            positionId: lastItem.id,
            expiresAt: Math.floor(
              (dependencies.now?.() ?? new Date()).getTime() / 1_000,
            ) + PUBLIC_API_CURSOR_TTL_SECONDS,
          }),
        }
      : {}),
  }
}

async function createSignedContinuationPage<T extends { id: string }>(
  c: Context,
  dependencies: PublicApiDependencies,
  scope: {
    workspaceId: string
    actorId: string
    resource: string
    filters: Record<string, string | number | undefined>
  },
  loadPage: (
    continuation: string | undefined,
    limit: number,
  ) => Promise<{
    items: T[]
    hasMore: boolean
    nextContinuation?: string
  }>,
  getTimestamp: (value: T) => string,
) {
  return createOrderedSignedContinuationPage(c, dependencies, scope, loadPage, (left, right) =>
    getTimestamp(right).localeCompare(getTimestamp(left)) ||
    right.id.localeCompare(left.id))
}

/**
 * Wraps a downstream continuation page in a signed, scope-bound public cursor.
 *
 * @param c - Request context.
 * @param dependencies - Router dependencies holding the cursor secret and clock.
 * @param scope - Workspace, actor, resource, and filters the cursor is bound to.
 * @param loadPage - Loads one downstream page.
 * @param compare - Optional ordering; the downstream order is kept when omitted.
 * @returns Public page with an optional signed cursor.
 */
async function createOrderedSignedContinuationPage<T>(
  c: Context,
  dependencies: PublicApiDependencies,
  scope: {
    /** Workspace ID. */
    workspaceId: string
    /** Credential or user actor ID. */
    actorId: string
    /** Canonical route the cursor belongs to. */
    resource: string
    /** Filters the cursor is bound to. */
    filters: Record<string, string | number | undefined>
  },
  loadPage: (
    continuation: string | undefined,
    limit: number,
  ) => Promise<{
    /** Page items. */
    items: T[]
    /** Whether another page exists. */
    hasMore: boolean
    /** Downstream continuation. */
    nextContinuation?: string
  }>,
  compare?: (left: T, right: T) => number,
) {
  const limit = readPageLimit(c.req.query('limit'))
  const fingerprint = createFilterFingerprint(scope.filters)
  const cursor = c.req.query('cursor')
    ? readCursor(c.req.query('cursor')!, dependencies.cursorSecret, {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        resource: scope.resource,
        fingerprint,
        limit,
        kind: 'continuation',
      }, dependencies.now?.() ?? new Date())
    : undefined
  const page = await loadPage(cursor?.continuation, limit)
  if (page.hasMore !== (page.nextContinuation !== undefined)) {
    throw new PublicApiServiceError(
      503,
      'temporarily_unavailable',
      'List continuation state is invalid.',
      true,
    )
  }
  const items = compare ? [...page.items].sort(compare) : [...page.items]
  return {
    items,
    hasMore: page.hasMore,
    ...(page.nextContinuation
      ? {
          nextCursor: createCursor(dependencies.cursorSecret, {
            version: 3,
            kind: 'continuation',
            workspaceId: scope.workspaceId,
            actorId: scope.actorId,
            resource: scope.resource,
            fingerprint,
            limit,
            continuation: page.nextContinuation,
            expiresAt: Math.floor(
              (dependencies.now?.() ?? new Date()).getTime() / 1_000,
            ) + PUBLIC_API_CURSOR_TTL_SECONDS,
          }),
        }
      : {}),
  }
}

/** Public/management list cursor の署名 payload です。 */
type SignedCursor = {
  /** Cursor schema version です。 */
  version: 3
  /** Keyset page または downstream continuation の cursor 種別です。 */
  kind: 'keyset' | 'continuation'
  /** Cursor を束縛する Workspace ID です。 */
  workspaceId: string
  /** Cursor を束縛する credential または management user ID です。 */
  actorId: string
  /** Cursor を発行した canonical route/resource です。 */
  resource: string
  /** Filter set の fingerprint です。 */
  fingerprint: string
  /** Cursor を発行した page limit です。 */
  limit: number
  /** 次 page の直前にある resource の timestamp です。 */
  positionTimestamp?: string
  /** 次 page の直前にある resource ID です。 */
  positionId?: string
  /** Downstream store が発行した opaque continuation です。 */
  continuation?: string
  /** Cursor を利用できる期限の Unix epoch seconds です。 */
  expiresAt: number
}

function createCursor(secret: string, cursor: SignedCursor) {
  const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
  const signature = createHmac('sha256', secret).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

function readCursor(
  cursor: string,
  secret: string,
  scope: Pick<
    SignedCursor,
    'kind' | 'workspaceId' | 'actorId' | 'resource' | 'fingerprint' | 'limit'
  >,
  now: Date,
) {
  const [payload, signature, extra] = cursor.split('.')
  if (!payload || !signature || extra) throw invalidCursor()
  const expected = Buffer.from(createHmac('sha256', secret).update(payload).digest('base64url'))
  const received = Buffer.from(signature)
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) throw invalidCursor()
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    throw invalidCursor()
  }
  const value = requireRecord(parsed, 'Cursor is invalid.')
  if (
    value.version !== 3 ||
    value.kind !== scope.kind ||
    value.workspaceId !== scope.workspaceId ||
    value.actorId !== scope.actorId ||
    value.resource !== scope.resource ||
    value.fingerprint !== scope.fingerprint ||
    value.limit !== scope.limit ||
    !Number.isSafeInteger(value.expiresAt) ||
    (value.expiresAt as number) <= Math.floor(now.getTime() / 1_000) ||
    (
      scope.kind === 'keyset' &&
      (
        typeof value.positionTimestamp !== 'string' ||
        value.positionTimestamp.length === 0 ||
        value.positionTimestamp.length > 128 ||
        typeof value.positionId !== 'string' ||
        value.positionId.length === 0 ||
        value.positionId.length > 512 ||
        value.continuation !== undefined
      )
    ) ||
    (
      scope.kind === 'continuation' &&
      (
        value.positionTimestamp !== undefined ||
        value.positionId !== undefined ||
        typeof value.continuation !== 'string' ||
        value.continuation.length === 0 ||
        value.continuation.length > 8_192
      )
    )
  ) throw invalidCursor()
  return value as SignedCursor
}

function invalidCursor() {
  return new PublicApiServiceError(400, 'invalid_request', 'Cursor is invalid or belongs to another scope.')
}

/**
 * Reads the body of a stored idempotency response without validating the response.
 *
 * @param value - Stored response.
 * @returns The body, or undefined when the response is not an object.
 */
function readStoredResponseBody(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'body' in value ? value.body : undefined
}

function requireStoredResponse(value: unknown) {
  const response = requireRecord(value, 'Stored idempotency response is invalid.')
  if (
    response.status !== 200 &&
    response.status !== 201 &&
    response.status !== 202 &&
    response.status !== 204
  ) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Stored idempotency response is invalid.', true)
  }
  if (!('body' in response)) {
    throw new PublicApiServiceError(
      503,
      'temporarily_unavailable',
      'Stored idempotency response is invalid.',
      true,
    )
  }
  return response as { status: 200 | 201 | 202 | 204; body: unknown }
}

/**
 * Returns the configured directory service or reports that the directory is unavailable.
 *
 * @param dependencies - Router dependencies.
 * @returns Directory service.
 */
function requireDirectoryService(dependencies: PublicApiDependencies): PublicDirectoryService {
  if (!dependencies.directory) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'The directory is not configured.', true)
  }
  return dependencies.directory
}

/**
 * Returns the configured attachment service or reports that attachments are unavailable.
 *
 * @param dependencies - Router dependencies.
 * @returns Attachment service.
 */
function requireAttachmentService(dependencies: PublicApiDependencies): PublicAttachmentService {
  if (!dependencies.attachments) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Attachments are not configured.', true)
  }
  return dependencies.attachments
}

/**
 * Returns the configured Planning service or reports that Planning is unavailable.
 *
 * @param dependencies - Router dependencies.
 * @returns Planning service.
 */
function requirePlanningService(dependencies: PublicApiDependencies): PublicPlanningService {
  if (!dependencies.planning) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Planning is not configured.', true)
  }
  return dependencies.planning
}

/** Lifecycle statuses a Planning entity can have. */
const PLANNING_ENTITY_STATUSES = ['proposed', 'planned', 'active', 'paused', 'completed', 'canceled'] as const

/** Health values a Planning entity or update can state. */
const PLANNING_HEALTH_VALUES = ['unknown', 'on-track', 'at-risk', 'off-track'] as const

/** Risk levels a Planning entity or update can state. */
const PLANNING_RISK_VALUES = ['none', 'low', 'medium', 'high', 'critical'] as const

/** Longest description of a Planning entity, in UTF-8 bytes, as the Planning store accepts it. */
const PLANNING_DESCRIPTION_MAX_BYTES = 20_000

/** Longest text of one health update field the Public API accepts. */
const PLANNING_UPDATE_TEXT_MAX_LENGTH = 4_096

/** Longest text of one health update field, in UTF-8 bytes, as the Planning store accepts it. */
const PLANNING_UPDATE_TEXT_MAX_BYTES = 8_000

/**
 * Reads one optional health update text, which the Planning store also limits in UTF-8 bytes.
 *
 * @param value - Untrusted value.
 * @param label - Field name used in the error.
 * @returns The text, or undefined when it is absent.
 */
function readPlanningUpdateText(value: unknown, label: string): string | undefined {
  const text = readOptionalString(value, label, PLANNING_UPDATE_TEXT_MAX_LENGTH)
  if (text !== undefined && new TextEncoder().encode(text).length > PLANNING_UPDATE_TEXT_MAX_BYTES) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be at most ${PLANNING_UPDATE_TEXT_MAX_BYTES} bytes of UTF-8.`)
  }
  return text
}

/**
 * Reads an optional value that must be one of a fixed list.
 *
 * @param value - Untrusted value.
 * @param allowed - Accepted values.
 * @param label - Field name used in the error.
 * @returns The value, or undefined when it is absent.
 */
function readOptionalEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T | undefined {
  if (value === undefined) return undefined
  const found = allowed.find((candidate) => candidate === value)
  if (found === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', `${label} must be one of ${allowed.join(', ')}.`)
  }
  return found
}

/**
 * Reads an optional Planning graph revision.
 *
 * @param value - Untrusted value.
 * @returns The revision, or undefined when it is absent.
 */
function readOptionalPlanningRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PublicApiServiceError(400, 'validation_failed', 'expectedRevision must be a non-negative integer.')
  }
  return value
}

/**
 * Reads a Planning entity description, which the Planning store limits in UTF-8 bytes.
 *
 * @param value - Untrusted value.
 * @returns The description, or undefined when it is absent or blank.
 */
function readPlanningDescription(value: unknown): string | undefined {
  const description = readOptionalString(value, 'description', PLANNING_DESCRIPTION_MAX_BYTES)
  if (description !== undefined && new TextEncoder().encode(description).length > PLANNING_DESCRIPTION_MAX_BYTES) {
    throw new PublicApiServiceError(400, 'validation_failed', 'description must be at most 20 KB of UTF-8.')
  }
  return description
}

/**
 * Reads the optional Team and Project query of a Planning list; a Project needs its Team.
 *
 * @param c - Request context.
 * @returns The scope.
 */
function readPlanningScopeQuery(c: Context): { teamId?: string, projectId?: string } {
  const teamId = c.req.query('teamId')
  const projectId = c.req.query('projectId')
  if (projectId !== undefined && teamId === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', 'projectId needs teamId.')
  }
  return {
    ...(teamId === undefined ? {} : { teamId: readRouteId(teamId, 'teamId') }),
    ...(projectId === undefined ? {} : { projectId: readRouteId(projectId, 'projectId') }),
  }
}

/**
 * Reads a health update target from a JSON value.
 *
 * @param value - Untrusted value.
 * @returns The target.
 */
function readPlanningUpdateTargetValue(value: unknown): PlanningUpdateTarget {
  const target = requireRecord(value, 'target must be an object.')
  if (target.type === 'project') {
    assertAllowedFields(target, ['type', 'teamId', 'projectId'], 'target')
    return { type: 'project', teamId: readIdentifier(target.teamId, 'target.teamId'), projectId: readIdentifier(target.projectId, 'target.projectId') }
  }
  if (target.type === 'team') {
    assertAllowedFields(target, ['type', 'teamId'], 'target')
    return { type: 'team', teamId: readIdentifier(target.teamId, 'target.teamId') }
  }
  if (target.type === 'initiative') {
    assertAllowedFields(target, ['type', 'entityId'], 'target')
    return { type: 'initiative', entityId: readIdentifier(target.entityId, 'target.entityId') }
  }
  throw new PublicApiServiceError(400, 'validation_failed', 'target.type must be project, team, or initiative.')
}

/**
 * Reads the health update target of `GET /api/v1/planning/status-updates` from its query.
 *
 * @param c - Request context.
 * @returns The target.
 */
function readPlanningUpdateTargetQuery(c: Context): PlanningUpdateTarget {
  const type = c.req.query('targetType')
  return readPlanningUpdateTargetValue({
    type,
    ...(type === 'initiative'
      ? { entityId: c.req.query('entityId') }
      : {
          teamId: c.req.query('teamId'),
          ...(type === 'project' ? { projectId: c.req.query('projectId') } : {}),
        }),
  })
}

/**
 * Reads the opaque cursor of a health update page; the Planning store checks that it belongs to
 * the requested target.
 *
 * @param value - Untrusted query value.
 * @returns The cursor.
 */
function readOpaquePlanningCursor(value: string): string {
  if (!value || value.length > 2_048 || containsAsciiControl(value, false)) {
    throw new PublicApiServiceError(400, 'invalid_request', 'cursor is invalid.')
  }
  return value
}

/**
 * Reads the body of `POST /api/v1/planning/milestones`.
 *
 * @param value - Untrusted JSON body.
 * @returns The creation request.
 */
function readCreatePublicMilestoneRequest(value: unknown): CreatePublicMilestoneRequest {
  const body = requireRecord(value, 'Milestone body is required.')
  assertAllowedFields(body, [
    'title', 'description', 'parentId', 'teamId', 'projectId', 'ownerMemberId',
    'status', 'health', 'risk', 'targetDate', 'baselineDate', 'expectedRevision',
  ], 'Milestone body')
  const teamId = body.teamId === undefined ? undefined : readIdentifier(body.teamId, 'teamId')
  const projectId = body.projectId === undefined ? undefined : readIdentifier(body.projectId, 'projectId')
  if (projectId !== undefined && teamId === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', 'projectId needs teamId.')
  }
  const description = readPlanningDescription(body.description)
  const status = readOptionalEnum(body.status, PLANNING_ENTITY_STATUSES, 'status')
  const health = readOptionalEnum(body.health, PLANNING_HEALTH_VALUES, 'health')
  const risk = readOptionalEnum(body.risk, PLANNING_RISK_VALUES, 'risk')
  const expectedRevision = readOptionalPlanningRevision(body.expectedRevision)
  return {
    title: readRequiredString(body.title, 'title'),
    ...(description === undefined ? {} : { description }),
    parentId: readIdentifier(body.parentId, 'parentId'),
    ...(teamId === undefined ? {} : { teamId }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(body.ownerMemberId === undefined ? {} : { ownerMemberId: readIdentifier(body.ownerMemberId, 'ownerMemberId') }),
    ...(status === undefined ? {} : { status }),
    ...(health === undefined ? {} : { health }),
    ...(risk === undefined ? {} : { risk }),
    targetDate: readIsoDate(body.targetDate, 'targetDate'),
    ...(body.baselineDate === undefined ? {} : { baselineDate: readIsoDate(body.baselineDate, 'baselineDate') }),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  }
}

/**
 * Reads the body of `PATCH /api/v1/planning/milestones/{milestoneId}`.
 *
 * @param value - Untrusted JSON body.
 * @returns The changed fields.
 */
function readUpdatePublicMilestoneRequest(value: unknown): UpdatePublicMilestoneRequest {
  const body = requireRecord(value, 'Milestone patch is required.')
  assertAllowedFields(body, [
    'expectedRevision', 'title', 'description', 'ownerMemberId', 'status', 'health', 'risk', 'targetDate', 'baselineDate',
  ], 'Milestone patch')
  const description = body.description === null ? null : readPlanningDescription(body.description)
  const status = readOptionalEnum(body.status, PLANNING_ENTITY_STATUSES, 'status')
  const health = readOptionalEnum(body.health, PLANNING_HEALTH_VALUES, 'health')
  const risk = readOptionalEnum(body.risk, PLANNING_RISK_VALUES, 'risk')
  const expectedRevision = readOptionalPlanningRevision(body.expectedRevision)
  const patch: UpdatePublicMilestoneRequest = {
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(body.title === undefined ? {} : { title: readRequiredString(body.title, 'title') }),
    ...(description === undefined ? {} : { description }),
    ...(body.ownerMemberId === undefined ? {} : { ownerMemberId: readIdentifier(body.ownerMemberId, 'ownerMemberId') }),
    ...(status === undefined ? {} : { status }),
    ...(health === undefined ? {} : { health }),
    ...(risk === undefined ? {} : { risk }),
    ...(body.targetDate === undefined ? {} : { targetDate: readIsoDate(body.targetDate, 'targetDate') }),
    ...(body.baselineDate === undefined ? {} : { baselineDate: readIsoDate(body.baselineDate, 'baselineDate') }),
  }
  if (Object.keys(patch).every((field) => field === 'expectedRevision')) {
    throw new PublicApiServiceError(400, 'validation_failed', 'Send at least one field to change.')
  }
  return patch
}

/**
 * Reads the body of `PUT /api/v1/work-items/{workItemId}/planning`.
 *
 * @param value - Untrusted JSON body.
 * @returns The Cycle and Milestone changes.
 */
function readUpdatePublicWorkItemPlanningRequest(value: unknown): UpdatePublicWorkItemPlanningRequest {
  const body = requireRecord(value, 'Work Item Planning body is required.')
  assertAllowedFields(body, ['expectedRevision', 'cycleId', 'milestoneId'], 'Work Item Planning body')
  const expectedRevision = readOptionalPlanningRevision(body.expectedRevision)
  const revision = expectedRevision === undefined ? {} : { expectedRevision }
  const cycleId = body.cycleId === undefined || body.cycleId === null ? body.cycleId : readIdentifier(body.cycleId, 'cycleId')
  const milestoneId = body.milestoneId === undefined || body.milestoneId === null
    ? body.milestoneId
    : readIdentifier(body.milestoneId, 'milestoneId')
  if (cycleId !== undefined) return { ...revision, cycleId, ...(milestoneId === undefined ? {} : { milestoneId }) }
  if (milestoneId !== undefined) return { ...revision, milestoneId }
  throw new PublicApiServiceError(400, 'validation_failed', 'Send cycleId, milestoneId, or both.')
}

/**
 * Reads the body of `POST /api/v1/planning/status-updates`.
 *
 * @param value - Untrusted JSON body.
 * @returns The health update.
 */
function readCreatePublicPlanningStatusUpdateRequest(value: unknown): CreatePublicPlanningStatusUpdateRequest {
  const body = requireRecord(value, 'Status update body is required.')
  assertAllowedFields(body, [
    'target', 'health', 'risk', 'summary', 'riskSummary', 'decisionSummary', 'helpNeeded', 'nextAction', 'expectedRevision',
  ], 'Status update body')
  const health = readOptionalEnum(body.health, PLANNING_HEALTH_VALUES, 'health')
  if (health === undefined) throw new PublicApiServiceError(400, 'validation_failed', 'health is required.')
  const risk = readOptionalEnum(body.risk, PLANNING_RISK_VALUES, 'risk')
  const expectedRevision = readOptionalPlanningRevision(body.expectedRevision)
  const summary = readPlanningUpdateText(body.summary, 'summary')
  if (summary === undefined) throw new PublicApiServiceError(400, 'validation_failed', 'summary is required.')
  const texts = Object.fromEntries((['riskSummary', 'decisionSummary', 'helpNeeded', 'nextAction'] as const)
    .map((field) => [field, readPlanningUpdateText(body[field], field)])
    .filter(([, text]) => text !== undefined))
  return {
    target: readPlanningUpdateTargetValue(body.target),
    health,
    ...(risk === undefined ? {} : { risk }),
    summary,
    ...texts,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  }
}

/**
 * Returns the configured relation service or reports that relations are unavailable.
 *
 * @param dependencies - Router dependencies.
 * @returns Relation service.
 */
function requireRelationService(dependencies: PublicApiDependencies): PublicWorkItemRelationService {
  if (!dependencies.workItemRelations) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Work Item relations are not configured.', true)
  }
  return dependencies.workItemRelations
}

/**
 * Reads a relation type from a request.
 *
 * @param value - Untrusted relation type.
 * @returns The relation type.
 */
function readPublicWorkItemRelationType(value: unknown): PublicWorkItemRelationType {
  if (isPublicWorkItemRelationType(value)) return value
  throw new PublicApiServiceError(
    400,
    'validation_failed',
    'Relation type must be parent, child, blocks, blockedBy, related, or duplicate.',
  )
}

/**
 * Reads the body of a relation create request.
 *
 * @param value - Untrusted JSON body.
 * @returns The relation type and the other Work Item.
 */
function readCreatePublicWorkItemRelationRequest(value: unknown): CreatePublicWorkItemRelationRequest {
  const body = requireRecord(value, 'Relation body is required.')
  assertAllowedFields(body, ['type', 'targetWorkItemId'], 'Relation body')
  return {
    type: readPublicWorkItemRelationType(body.type),
    targetWorkItemId: readIdentifier(body.targetWorkItemId, 'targetWorkItemId'),
  }
}

/**
 * Reads an optional identifier query parameter.
 *
 * @param value - Raw query value.
 * @param label - Parameter name used in the error.
 * @returns The identifier, or undefined when the parameter is absent.
 * @throws PublicApiServiceError 400 when the value is not a valid identifier.
 */
function readOptionalQueryId(value: string | undefined, label: string): string | undefined {
  return value === undefined ? undefined : readRouteId(value, label)
}

/**
 * Reads a Document title from a request body.
 *
 * @param value - Raw title.
 * @returns The trimmed title.
 * @throws PublicApiServiceError 400 when the title is empty, too long, or has control characters.
 */
function readPublicDocumentTitle(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > PUBLIC_DOCUMENT_TITLE_MAX_LENGTH ||
    /[\u2028\u2029]/u.test(value) ||
    containsAsciiControl(value, false)
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `title is required and must be at most ${PUBLIC_DOCUMENT_TITLE_MAX_LENGTH} characters on one line.`,
    )
  }
  return value.trim()
}

/**
 * Reads a Markdown Document body from a request body.
 *
 * @param value - Raw Markdown.
 * @returns The Markdown.
 * @throws PublicApiServiceError 400 when it is not text, is too long, or has control characters.
 */
function readPublicDocumentContent(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > PUBLIC_DOCUMENT_CONTENT_MAX_LENGTH ||
    containsAsciiControl(value, true)
  ) {
    throw new PublicApiServiceError(
      400,
      'validation_failed',
      `content must be Markdown text of at most ${PUBLIC_DOCUMENT_CONTENT_MAX_LENGTH} characters.`,
    )
  }
  return value
}

/**
 * Reads the body of `POST /api/v1/documents`.
 *
 * @param value - Parsed JSON body.
 * @returns The page to create.
 * @throws PublicApiServiceError 400 when a field is missing, unknown, or invalid.
 */
function readCreatePublicDocumentRequest(value: unknown): CreatePublicDocumentRequest {
  const body = requireRecord(value, 'Document body is required.')
  assertAllowedFields(body, ['title', 'content', 'projectId', 'parentId', 'workItem'], 'Document body')
  let workItem: CreatePublicDocumentRequest['workItem']
  if (body.workItem !== undefined) {
    const link = requireRecord(body.workItem, 'workItem must be an object.')
    assertAllowedFields(link, ['teamId', 'workItemId'], 'workItem')
    workItem = {
      teamId: readIdentifier(link.teamId, 'workItem.teamId'),
      workItemId: readIdentifier(link.workItemId, 'workItem.workItemId'),
    }
  }
  return {
    title: readPublicDocumentTitle(body.title),
    content: readPublicDocumentContent(body.content),
    ...(body.projectId === undefined ? {} : { projectId: readIdentifier(body.projectId, 'projectId') }),
    ...(body.parentId === undefined ? {} : { parentId: readIdentifier(body.parentId, 'parentId') }),
    ...(workItem === undefined ? {} : { workItem }),
  }
}

/**
 * Reads the body of `PATCH /api/v1/documents/{documentId}`.
 *
 * @param value - Parsed JSON body.
 * @returns The expected revision and the changes.
 * @throws PublicApiServiceError 400 when a field is unknown or invalid, or nothing changes.
 */
function readUpdatePublicDocumentRequest(value: unknown): UpdatePublicDocumentRequest {
  const body = requireRecord(value, 'Document patch is required.')
  assertAllowedFields(body, ['expectedRevision', 'title', 'content'], 'Document patch')
  if (body.title === undefined && body.content === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', 'Pass title, content, or both.')
  }
  return {
    expectedRevision: readPositiveInteger(body.expectedRevision, 'expectedRevision'),
    ...(body.title === undefined ? {} : { title: readPublicDocumentTitle(body.title) }),
    ...(body.content === undefined ? {} : { content: readPublicDocumentContent(body.content) }),
  }
}

/**
 * Returns the configured web link adapter.
 *
 * @param dependencies - Public API dependencies.
 * @returns The adapter.
 * @throws PublicApiServiceError 503 when the adapter is not configured.
 */
function requireWebLinkService(dependencies: PublicApiDependencies): PublicWorkItemWebLinkService {
  if (!dependencies.workItemWebLinks) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Work Item web links are not configured.', true)
  }
  return dependencies.workItemWebLinks
}

/**
 * Reads the body of `POST /api/v1/work-items/{workItemId}/web-links`.
 *
 * @param value - Parsed JSON body.
 * @returns The normalized URL and title.
 * @throws PublicApiServiceError 400 when the URL is not an `http` or `https` URL without
 *   credentials, or the title is too long.
 */
function readCreatePublicWorkItemWebLinkRequest(value: unknown): CreatePublicWorkItemWebLinkRequest {
  const body = requireRecord(value, 'Web link body is required.')
  assertAllowedFields(body, ['url', 'title'], 'Web link body')
  const url = parseWorkItemWebLinkUrl(body.url)
  if (url === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', 'url must be an http or https URL of up to 2048 characters without a user name or password.')
  }
  const title = parseWorkItemWebLinkTitle(body.title)
  if (title === undefined) {
    throw new PublicApiServiceError(400, 'validation_failed', 'title must be text of up to 256 characters without control characters.')
  }
  return { url, ...(title === null ? {} : { title }) }
}

/**
 * Reads a web link ID from the path.
 *
 * @param value - Untrusted path segment.
 * @returns The link ID.
 * @throws PublicApiServiceError 400 when it is not a link ID.
 */
function readWebLinkId(value: string | undefined): string {
  if (value === undefined || !/^[0-9a-f]{32}$/u.test(value)) {
    throw new PublicApiServiceError(400, 'validation_failed', 'linkId is invalid.')
  }
  return value
}

/** Fields of one subtask in a batch body. */
const SUBTASK_BATCH_ENTRY_FIELDS = ['title', 'description', 'assigneeUserId', 'priority', 'workItemTypeId', 'dueDate'] as const

/** Longest description a Work Item created through the Public API may have. */
const PUBLIC_WORK_ITEM_DESCRIPTION_MAX_LENGTH = 100_000

/**
 * Reads the body of `POST /api/v1/work-items/{workItemId}/subtask-batches`.
 *
 * @param value - Parsed JSON body.
 * @returns The subtasks in order.
 * @throws PublicApiServiceError 400 when the list is empty, too long, or has an invalid entry.
 */
function readCreatePublicSubtaskBatchRequest(value: unknown): CreatePublicSubtaskBatchRequest {
  const body = requireRecord(value, 'Subtask batch body is required.')
  assertAllowedFields(body, ['subtasks'], 'Subtask batch body')
  if (!Array.isArray(body.subtasks) || body.subtasks.length === 0 || body.subtasks.length > PUBLIC_SUBTASK_BATCH_LIMIT) {
    throw new PublicApiServiceError(400, 'validation_failed', `subtasks must list 1 to ${PUBLIC_SUBTASK_BATCH_LIMIT} entries.`)
  }
  return {
    subtasks: body.subtasks.map((entry: unknown, index): PublicSubtaskBatchEntry => {
      const label = `subtasks[${index}]`
      const record = requireRecord(entry, `${label} must be an object.`)
      assertAllowedFields(record, SUBTASK_BATCH_ENTRY_FIELDS, label)
      const optional = Object.fromEntries(SUBTASK_BATCH_ENTRY_FIELDS
        .filter((field) => field !== 'title')
        .map((field) => [field, readOptionalString(
          record[field],
          `${label}.${field}`,
          // Each entry takes what `POST /api/v1/work-items` takes, so the reservation never refuses a creatable subtask.
          field === 'description' ? PUBLIC_WORK_ITEM_DESCRIPTION_MAX_LENGTH : undefined,
        )])
        .filter(([, text]) => text !== undefined))
      return { title: readRequiredString(record.title, `${label}.title`), ...optional }
    }),
  }
}

/**
 * Returns the configured Document service or reports that Documents are unavailable.
 *
 * @param dependencies - Router dependencies.
 * @returns Document service.
 */
function requireDocumentService(dependencies: PublicApiDependencies): PublicDocumentService {
  if (!dependencies.documents) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Documents are not configured.', true)
  }
  return dependencies.documents
}

/**
 * Returns the agent telemetry receiver or reports that it is unavailable.
 *
 * @param dependencies - Public API dependencies.
 * @returns The receiver.
 */
function requireAgentTelemetryService(dependencies: PublicApiDependencies): PublicAgentTelemetryService {
  if (!dependencies.agentTelemetry) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Agent telemetry is not configured.', true)
  }
  return dependencies.agentTelemetry
}

/**
 * Returns the configured Agent Run service or reports that runs are unavailable.
 *
 * @param dependencies - Router dependencies.
 * @returns Agent Run service.
 */
function requireAgentRunService(dependencies: PublicApiDependencies): PublicAgentRunService {
  if (!dependencies.agentRuns) {
    throw new PublicApiServiceError(503, 'temporarily_unavailable', 'Agent Runs are not configured.', true)
  }
  return dependencies.agentRuns
}

/**
 * Converts an Agent Run failure to a stable problem, keeping the reason in `errors`.
 *
 * @param error - Agent Run failure.
 * @returns Public problem error.
 */
function toAgentRunProblemError(error: AgentRunError): PublicApiServiceError {
  const violations: ApiProblemViolation[] = error.reason
    ? [{ pointer: error.pointer ?? '', code: error.reason, message: error.message }]
    : error.pointer
      ? [{ pointer: error.pointer, code: 'invalid', message: error.message }]
      : []
  return new PublicApiServiceError(
    error.status,
    error.category,
    error.message,
    error.category === 'temporarily_unavailable' || error.category === 'rate_limited',
    violations,
  )
}
