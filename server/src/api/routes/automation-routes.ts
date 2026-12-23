import { createHash } from 'node:crypto'
import {
  AUTOMATION_EXECUTION_DEAD_LETTERED_EVENT_TYPE,
  AUTOMATION_FAILURE_NOTIFICATION_ADMIN_LIMIT,
  AUTOMATION_RULE_RATE_LIMITED_EVENT_TYPE,
  DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
  createNotificationMessage,
  type AutomationAction,
  type AutomationExecution,
  type AutomationExecutionStatus,
  type AutomationRule,
  type AutomationInboundWebhookDeliveryResponse,
  type AutomationTemplateApplication,
  type AutomationValue,
  type BulkOperation,
  type BulkOperationItemResult,
  type BulkOperationPreview,
  type BulkOperationRequest,
  type CreateWebhookTriageEntryInput,
  type UpdateAutomationRuleInput,
  type UpdateAutomationTemplateInput,
  type UpdateRecurringWorkInput,
  type WorkItemConfiguration,
  type WorkItemScheduleWeekday,
  type WorkflowStatusCategory,
} from '@mukuroji/contracts'
import type { Hono } from 'hono'
import type { Context } from 'hono'
import { resolveTrustedClientAddress } from '../../infrastructure/http/trusted-request-source'
import { CognitoServiceError } from '../../modules/authentication'
import { ProjectDataError, readLocalizedNames } from '../../modules/directory'
import {
  createAuditEvent,
  createAuditEventId,
  createAuditEventTransactPut,
  createMutationAuditContext,
  createRequestFingerprint,
  calculateAuditExpiresAt,
  getConfiguredAuditTableName,
  getConfiguredAuditRetentionDays,
  type AuditEventV1,
  type MutationAuditContext,
} from '../../modules/audit/audit'
import {
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  readAssignedProjectId,
  readTeamIssueAssigneeUserId,
  applyWorkItemStatusTransitionToActualDates,
  isStoredContributorAssignmentList,
  normalizeWorkItemSchedule,
  workItemScheduleInstantToLocalDate,
  type TeamIssueResponseItem,
  type UpdateTeamIssueRequestBody,
  type UpdateTeamIssueResponse,
  type WorkItemAuthorizationSnapshot,
} from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import {
  createProjectCollaborationEntityKey,
  createWorkItemCollaborationEntityKey,
  type CollaborationAuthorizationConditionCheck,
} from '../../modules/collaboration/collaboration'
import { FileProofingError } from '../../modules/files/file-proofing'
import {
  WorkItemConfigurationError,
  validateWorkItemConfiguration,
  type WorkItemConfigurationTransactionItems,
} from '../../modules/work-items/work-item-configuration'
import {
  AUTOMATION_TEMPLATE_APPLICATION_LEASE_MS,
  AutomationEngine,
  AutomationError,
  applyBulkOperation,
  createBulkReassignMemberPatch,
  createBulkReassignMemberUndoPayload,
  deliverAutomationWebhook,
  isBulkReassignMemberApplied,
  isBulkReassignMemberUndoApplied,
  listBulkReassignMemberRemovedShares,
  createAutomationCommentId,
  deleteUnusedAutomationTemplate,
  dryRunAutomationRule,
  isAutomationInboundWebhookJsonContentType,
  isAutomationValue,
  normalizeAutomationActionFailure,
  orderBulkArchiveItems,
  parseAutomationInboundWebhookJson,
  previewBulkOperation,
  readAutomationInboundWebhookBody,
  readAutomationInboundWebhookTimestamp,
  retryBulkOperation,
  toAutomationInboundWebhookEndpoint,
  undoBulkOperation,
  validateApplyAutomationTemplateInput,
  validateAutomationInboundWebhookLifecycleInput,
  validateCreateAutomationInboundWebhookEndpointInput,
  assertTemplateTargetWithinOwnerTeam,
  teamScopeViolation,
  validateCreateAutomationRuleInput,
  validateCreateAutomationTemplateInput,
  validateCreateRecurringWorkInput,
  validateDeleteAutomationDefinitionInput,
  validateUpdateAutomationInboundWebhookEndpointInput,
  verifyAutomationInboundWebhookSignature,
  type AutomationActionExecutionContext,
  type AutomationActionExecutor,
  type AutomationEvent,
  type AutomationExecutionFailureKind,
  type AutomationExecutionFailureNotifier,
  type AutomationWorkCalendarSource,
  type AutomationInboundWebhookEndpointRecord,
  type AutomationInboundWebhookProvisioning,
  type AutomationInboundWebhookSecretReference,
  type BulkOperationAdapter,
} from '../../modules/automation'
import {
  PlanningError,
  requirePlanningWorkItemHasNoScheduleDependencies,
} from '../../modules/planning'
import {
  createTriageInputFingerprint,
  isTriageTeamIdentifier,
  readWebhookTriageEnvelope,
  TriageError,
} from '../../modules/triage'
import {
  ambientAutomationActionExecutorDependencies,
  type AutomationActionExecutorDependencies,
  automationDependencies,
  workItemDependencies,
  workspaceDependencies,
} from '../shared/app-dependencies'
import { toTriageErrorResponse } from '../shared/request-intake-access'
import {
  createProjectTemplateCalendarFingerprint,
  createProjectTemplateDependencies,
  createProjectTemplatePlanningEntities,
  createProjectTemplateWorkItems,
  expandProjectTemplatePlanningEntities,
  expandProjectTemplateWorkItems,
  findProjectTemplateProject,
  preflightProjectTemplatePlanning,
  preflightProjectTemplateWorkItems,
  previewProjectTemplateApplication,
  requireProjectTemplateStartDate,
} from '../shared/automation-project-template'
import {
  createAutomationWorkItemCreateBody,
  mapAutomationErrorStatus,
  readAutomationMetadataText,
  readAutomationText,
  validateWorkItemConfigurationUsage,
} from '../shared/automation-access'
import {
  createTeamIssueAutomaticWatcherCandidates,
  readCollaborationAuthorizationConditionChecks,
  toWorkItemConfigurationErrorResponse,
} from '../shared/collaboration-access'
import {
  createProjectSearchDocument,
  projectWorkItemSearchDocumentBestEffort,
} from '../shared/document-access'
import { toCognitoDirectoryErrorResponse } from '../shared/enterprise-access'
import {
  prepareConfiguredUpdateWorkItem,
  requireApprovalReviewers,
  validateFileApprovalCompletionTransition,
  toFileProofingErrorResponse,
} from '../shared/file-approval-access'
import { createAgentRunReleaseOnRemovalItems } from '../shared/agent-run-access'
import {
  prepareWorkItemArchiveHierarchyConditionChecks,
  WORK_ITEM_HIERARCHY_CHANGED_ERROR_CODE,
} from '../shared/work-item-archive-hierarchy'
import { readBearerAccessToken, readJson } from '../shared/http'
import {
  readWorkItemActualDateCorrection,
  requireWorkItemActualDateCorrectionPermission,
} from '../shared/work-item-actual-dates'
import { createPlanningFencedWorkItemAuthorizationSnapshot } from '../shared/planning-access'
import {
  createApiMutationContext,
  createWorkspaceMutationContext,
  requireAssignedProjectPermission,
  requireTeamConfigurationAdministration,
  requireTeamPermission,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessRead,
  requireWorkspaceBusinessWrite,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import {
  assertAutomationActionsUseOwnerTeamProjects,
  listDelegatedManagementScopes,
  requireDelegatedManagement,
  requireSomeDelegatedManagement,
} from '../shared/team-delegated-management'
import { getEnv } from '../shared/runtime-config'
import {
  projectWorkItemMutationSearchDocumentBestEffort,
  projectWorkspaceSearchDocumentBestEffort,
} from '../shared/search-access'
import { isRecord, stableDigestStringify } from '../shared/value-guards'
import {
  loadAuthorizedTeamIssue,
  normalizeTeamIssueInput,
  requireAssignedProjectAcceptsNewWorkItems,
} from '../shared/work-item-access'
import {
  AUTOMATION_WORKFLOW_RULE_PRINCIPAL,
  createPersonWorkflowRulePrincipal,
  prepareConfiguredCreateWorkItem,
  validateWorkItemConfigurationReferences,
} from '../shared/work-item-configuration'
import { createDependencyFencedWorkItemAuthorizationSnapshot } from '../shared/work-item-schedule'
import { readNewWorkItemAcceptanceCriteria } from '../shared/work-item-acceptance-criteria'
import {
  createActiveMemberFence,
  readContributorAssignmentChange,
  withContributorAssignmentChange,
} from '../shared/work-item-contributors'
import {
  enforceActiveTenantForWorkspace,
  requireActiveWorkspaceAssignee,
} from '../shared/workspace-access'
import {
  applySharedCalendarToNewSchedule,
  readWorkspaceWorkItemCalendarPolicy,
} from '../shared/workspace-calendar'

async function readAutomationJson(c: Context) {
  const value = await readJson<unknown>(c.req)
  if (!isRecord(value)) {
    throw new AutomationError(
      'invalid-input',
      'InvalidAutomationInput',
      'A JSON object request body is required.',
    )
  }
  return value
}

/**
 * Authenticates an Automation request and enforces the minimum Workspace access for it.
 *
 * Automation rules, templates, recurring Work, and execution history describe the whole
 * Workspace, so even read access excludes guests. Callers that mutate data add their own
 * stricter check.
 *
 * @param c - Hono request context carrying the bearer token.
 * @param manage - Whether the route requires Workspace administration.
 * @returns The authenticated Workspace principal.
 */
async function authenticateAutomationPrincipal(c: Context, manage = false) {
  const accessToken = readBearerAccessToken(c)
  if (!accessToken) {
    throw new AutomationError('unauthenticated', 'AutomationAuthenticationRequired', 'Bearer token is required.')
  }
  const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
  if (manage) {
    requireWorkspaceAdministration(principal)
  } else {
    requireWorkspaceBusinessRead(principal)
  }
  return principal
}

function readRequiredInboundWebhookIdempotencyKey(c: Context) {
  const value = c.req.header('Idempotency-Key')?.trim()
  if (!value || value.length > 256) {
    throw new AutomationError(
      'invalid-input',
      'AutomationInboundWebhookIdempotencyKeyRequired',
      'A non-empty Idempotency-Key of at most 256 characters is required.',
    )
  }
  return value
}

function getAutomationInboundWebhookBaseUrl(c: Context) {
  return getEnv('AUTOMATION_INBOUND_WEBHOOK_BASE_URL')?.trim() || new URL(c.req.url).origin
}

async function requireAutomationInboundWebhookEndpoint(
  workspaceId: string,
  endpointId: string,
) {
  const endpoint = await automationDependencies.inboundWebhooks.getInboundWebhookEndpoint(workspaceId, endpointId)
  if (!endpoint) throw automationInboundWebhookNotFound()
  return endpoint
}

function toAutomationInboundWebhookSecretReference(
  endpoint: AutomationInboundWebhookEndpointRecord,
): AutomationInboundWebhookSecretReference {
  return {
    workspaceId: endpoint.workspaceId,
    endpointId: endpoint.id,
    secretId: endpoint.secretId,
    secretVersionId: endpoint.secretVersionId,
    secretGeneration: endpoint.secretGeneration,
  }
}

async function provisionAutomationInboundWebhookEndpoint(
  provisioning: AutomationInboundWebhookProvisioning,
) {
  const secretReference = toAutomationInboundWebhookSecretReference(provisioning.endpoint)
  try {
    const signingSecret = await automationDependencies.automationInboundWebhookSecrets.provision(secretReference)
    return {
      completed: await automationDependencies.inboundWebhooks.completeInboundWebhookProvisioning(provisioning),
      signingSecret,
    }
  } catch (error) {
    const current = await automationDependencies.inboundWebhooks.getInboundWebhookEndpoint(
      provisioning.endpoint.workspaceId,
      provisioning.endpoint.id,
    ).catch(() => undefined)
    if (current?.status === 'revoked') {
      await automationDependencies.automationInboundWebhookSecrets.delete(secretReference)
    }
    throw error
  }
}

function automationInboundWebhookNotFound() {
  return new AutomationError(
    'not-found',
    'AutomationInboundWebhookNotFound',
    'Inbound webhook endpoint was not found.',
  )
}

function automationInboundWebhookUnavailable() {
  return new AutomationError(
    'unavailable',
    'AutomationInboundWebhookUnavailable',
    'Inbound webhook service is unavailable.',
    true,
  )
}

function readAutomationPageLimit(value: string | undefined) {
  if (value === undefined) return undefined
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new AutomationError('invalid-input', 'InvalidAutomationQuery', 'Automation page limit is invalid.')
  }
  return limit
}

function readAutomationExecutionStatus(
  value: string | undefined,
): AutomationExecutionStatus | undefined {
  if (value === undefined) return undefined
  if (
    value === 'pending' ||
    value === 'running' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'dead-letter' ||
    value === 'skipped'
  ) return value
  throw new AutomationError('invalid-input', 'InvalidAutomationQuery', 'Automation execution status is invalid.')
}

function readWorkspaceBulkOperationRequest(
  value: Record<string, unknown>,
  workspaceId: string,
): BulkOperationRequest {
  return {
    ...value,
    workspaceId,
  } as BulkOperationRequest
}

async function requireBulkOperation(workspaceId: string, operationId: string) {
  const operation = await automationDependencies.bulkOperations.getBulkOperation(workspaceId, operationId)
  if (!operation) {
    throw new AutomationError('not-found', 'BulkOperationNotFound', 'Bulk operation was not found.')
  }
  return operation
}

/**
 * Restricts Bulk retry and undo operations to their initiating member.
 *
 * @param operation - Durable Bulk operation to authorize.
 * @param actorMemberKey - Current actor member key.
 */
export function requireBulkOperationOwner(operation: BulkOperation, actorMemberKey: string) {
  if (operation.actorMemberKey !== actorMemberKey) {
    throw new AutomationError('forbidden', 'BulkOperationForbidden', 'Bulk operation access is denied.')
  }
}

/**
 * Removes server-only undo snapshots from a Bulk operation response.
 *
 * @param operation - Durable Bulk operation to project.
 * @returns A response-safe copy of the operation.
 */
export function toBulkOperationResponse(operation: BulkOperation): BulkOperation {
  return {
    ...operation,
    items: operation.items.map((item) => {
      const redacted = { ...item }
      delete redacted.undoPayload
      return redacted
    }),
  }
}

function toBulkOperationPreviewResponse(preview: BulkOperationPreview): BulkOperationPreview {
  return {
    ...preview,
    items: preview.items.map((item) => {
      const redacted = { ...item }
      delete redacted.undoPayload
      return redacted
    }),
  }
}

async function putAutomationIngressEvent(
  c: Context,
  principal: WorkspacePrincipal,
  entityId: string,
  metadata: Record<string, unknown>,
) {
  const tableName = getConfiguredAuditTableName()
  if (!tableName) {
    throw new AutomationError('unavailable', 'AutomationAuditUnavailable', 'Audit outbox is not configured.', true)
  }
  const context = createApiMutationContext(c, principal, metadata)
  const event = createAuditEvent({
    context,
    eventType: 'form.submitted',
    entity: { type: 'automation-form', id: entityId },
    summary: 'Automation form was submitted.',
    metadata,
    expiresAt: calculateAuditExpiresAt(
      context.occurredAt,
      getConfiguredAuditRetentionDays(),
    ),
  })
  const auditEvents = workspaceDependencies.auditEvents
  if (!auditEvents.putEvent) {
    throw new AutomationError(
      'unavailable',
      'AutomationAuditUnavailable',
      'Audit outbox does not provide an immutable writer.',
      true,
    )
  }
  try {
    await auditEvents.putEvent(event)
  } catch (error) {
    if (error instanceof TypeError) {
      throw new AutomationError(
        'conflict',
        'IdempotencyConflict',
        'Idempotency key was already used with different automation ingress input.',
      )
    }
    throw error
  }
  return event
}

async function executeAutomationTemplateApplication(
  c: Context,
  principal: WorkspacePrincipal,
  initialApplication: AutomationTemplateApplication,
) {
  if (initialApplication.status === 'succeeded') return initialApplication
  assertTemplateApplicationNotFailed(initialApplication)
  const now = new Date()
  const application = await automationDependencies.ruleTemplates.claimTemplateApplication(
    initialApplication,
    now,
    new Date(now.getTime() + AUTOMATION_TEMPLATE_APPLICATION_LEASE_MS).toISOString(),
  )
  if (!application) {
    const current = await automationDependencies.ruleTemplates.getTemplateApplication(
      initialApplication.workspaceId,
      initialApplication.id,
    )
    if (current?.status === 'succeeded') return current
    if (current) assertTemplateApplicationNotFailed(current)
    throw new AutomationError(
      'conflict',
      'AutomationTemplateApplicationInProgress',
      'Template application is already in progress. Retry with the same Idempotency-Key.',
      true,
    )
  }

  try {
    const template = await automationDependencies.ruleTemplates.getTemplateVersion(
      application.workspaceId,
      application.templateId,
      application.templateVersion,
    )
    if (!template || template.kind !== application.kind) {
      throw new AutomationError(
        'unavailable',
        'AutomationTemplateVersionUnavailable',
        'Pinned template version is unavailable.',
        true,
      )
    }
    if (application.kind === 'project') {
      const target = application.target
      if (template.kind !== 'project' || target.kind !== 'project') {
        throw new AutomationError('unavailable', 'AutomationTemplateApplicationInvalid', 'Project template application is invalid.')
      }
      const {
        workItems: templateWorkItems,
        dependencies: templateDependencies = [],
        phases,
        milestones,
        ...projectPayload
      } = template.payload
      const names = readLocalizedNames(projectPayload)
      const needsStartDate = (templateWorkItems?.length ?? 0) > 0 ||
        (phases?.length ?? 0) > 0 ||
        (milestones?.length ?? 0) > 0
      const startDate = needsStartDate ? requireProjectTemplateStartDate(target.startDate) : undefined
      // A receipt reserved before the calendar was pinned expanded its WBS with the default.
      const calendarPolicy = application.calendarPolicy ?? DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY
      const expandedWorkItems = startDate && templateWorkItems && templateWorkItems.length > 0
        ? expandProjectTemplateWorkItems(templateWorkItems, startDate, calendarPolicy)
        : []
      const planningEntities = startDate
        ? expandProjectTemplatePlanningEntities({ phases, milestones }, startDate, calendarPolicy)
        : []
      if (expandedWorkItems.length > 0) {
        await preflightProjectTemplateWorkItems(principal, target.teamId, expandedWorkItems)
      }
      await preflightProjectTemplatePlanning(
        principal,
        target,
        template.payload,
        expandedWorkItems,
        planningEntities,
      )
      const createsContent = expandedWorkItems.length > 0 || planningEntities.length > 0
      /** Builds the receipt result once the numbers of Planning entities and dependencies that exist are known. */
      const createResult = (planningEntityCount: number, dependencyCount = templateDependencies.length) => ({
        kind: 'project' as const,
        teamId: target.teamId,
        projectId: application.id,
        name: names.nameJa,
        ...(expandedWorkItems.length > 0 ? { workItemCount: expandedWorkItems.length } : {}),
        ...(planningEntityCount > 0 ? { planningEntityCount } : {}),
        ...(dependencyCount > 0 ? { dependencyCount } : {}),
      })
      // A retry of a WBS application resumes with the Project that an earlier attempt created.
      const existingProject = createsContent
        ? await findProjectTemplateProject(principal.directoryId, target.teamId, application.id)
        : undefined
      const response = existingProject ? { project: existingProject } : await workspaceDependencies.projectDirectory.createProject(
        principal.directoryId,
        target.teamId,
        {
          ...projectPayload,
          idempotencyResourceId: application.id,
        },
        {
          userKey: principal.userKey,
          workspaceMemberVersion: principal.workspaceMember.version,
        },
        createApiMutationContext(
          c,
          principal,
          {
            applicationId: application.id,
            target,
            templateId: application.templateId,
            templateVersion: application.templateVersion,
          },
          application.id,
        ),
        // With Work Items or Planning, the receipt completes only after the last one exists, so a
        // retry resumes.
        createsContent
          ? []
          : [automationDependencies.ruleTemplates.createTemplateApplicationCompletionMutation(application, createResult(0))],
      )
      // The attempt that created the Project already projected it; a reused one may have been edited.
      if (!existingProject) {
        await projectWorkspaceSearchDocumentBestEffort(
          () => {
            return createProjectSearchDocument(
              principal.directoryId,
              target.teamId,
              response.project,
              principal.userKey,
              names.nameEn === response.project.name ? undefined : names.nameEn,
            )
          },
          'automation template Project creation',
          // A charter saved before this projection lands carries a revision; keep it.
          { unrevisioned: true },
        )
      }
      if (createsContent) {
        const { workItemIds, deletedIds } = expandedWorkItems.length > 0
          ? await createProjectTemplateWorkItems(
              c,
              principal,
              application,
              target.teamId,
              response.project.id,
              expandedWorkItems,
              [],
              undefined,
              false,
              // Only an application whose Project already existed may have created Work Items.
              existingProject !== undefined,
            )
          : { workItemIds: [], deletedIds: new Set<string>() }
        // Milestones left out under a Phase someone archived or moved are not counted.
        const planningEntityCount = await createProjectTemplatePlanningEntities(
          c,
          principal,
          application,
          target,
          response.project.id,
          planningEntities,
        )
        // Dependencies left out at Work Items a member deleted are not counted.
        const dependencyCount = await createProjectTemplateDependencies(
          principal,
          application,
          target.teamId,
          templateDependencies,
          expandedWorkItems,
          workItemIds,
          deletedIds,
        )
        const {
          runnerLeaseExpiresAt: _runnerLeaseExpiresAt,
          errorCode: _errorCode,
          errorMessage: _errorMessage,
          ...base
        } = application
        await automationDependencies.ruleTemplates.saveTemplateApplication(
          {
            ...base,
            status: 'succeeded',
            revision: application.revision + 1,
            result: createResult(planningEntityCount, dependencyCount),
            updatedAt: new Date().toISOString(),
          },
          application.revision,
        )
      }
      return await requireCompletedTemplateApplication(application)
    }

    if (template.kind !== 'workflow' || application.target.kind !== 'workflow') {
      throw new AutomationError('unavailable', 'AutomationTemplateApplicationInvalid', 'Workflow template application is invalid.')
    }
    const target = application.target
    const resolved = target.scopeType === 'workspace'
      ? await workItemDependencies.workItemConfigurations.getWorkspaceConfiguration(application.workspaceId)
      : await workItemDependencies.workItemConfigurations.getTeamConfiguration(
          application.workspaceId,
          target.scopeId,
        )
    const storedTargetRevision = target.scopeType === 'team' && resolved.inheritedFrom
      ? 0
      : resolved.configuration.revision
    if (storedTargetRevision !== target.expectedRevision) {
      throw new WorkItemConfigurationError(
        409,
        'WorkItemConfigurationRevisionConflict',
        'Work Item configuration changed. Reload and try again.',
      )
    }
    const configuration = validateWorkItemConfiguration({
      ...resolved.configuration,
      scopeType: target.scopeType,
      scopeId: target.scopeId,
      revision: target.expectedRevision,
      workflow: template.payload,
      ...(resolved.configuration.workItemTypes === undefined
        ? {}
        : {
            workItemTypes: remapWorkItemTypeWorkflowReferences(
              resolved.configuration.workItemTypes,
              resolved.configuration.workflow.id,
              template.payload.id,
            ),
          }),
      ...(target.expectedRevision === 0 ? { updatedAt: undefined } : {}),
    }, {
      scopeType: target.scopeType,
      scopeId: target.scopeId,
    })
    const result = {
      kind: 'workflow',
      scopeType: target.scopeType,
      scopeId: target.scopeId,
      revision: target.expectedRevision + 1,
    } as const
    const completionTransactItems = [
      automationDependencies.ruleTemplates.createTemplateApplicationCompletionMutation(application, result),
    ]
    const configurationAuditContext = createWorkspaceMutationContext(
      c,
      principal,
      {
        applicationId: application.id,
        target,
        templateId: application.templateId,
        templateVersion: application.templateVersion,
      },
      application.id,
    )
    if (target.scopeType === 'workspace') {
      await workItemDependencies.workItemConfigurations.saveWorkspaceConfiguration(
        application.workspaceId,
        configuration,
        async () => {
          await validateWorkItemConfigurationReferences(application.workspaceId, configuration)
          return validateWorkItemConfigurationUsage(application.workspaceId, configuration)
        },
        completionTransactItems,
        configurationAuditContext,
      )
    } else {
      await workItemDependencies.workItemConfigurations.saveTeamConfiguration(
        application.workspaceId,
        target.scopeId,
        configuration,
        async () => {
          await validateWorkItemConfigurationReferences(
            application.workspaceId,
            configuration,
            target.scopeId,
          )
          return validateWorkItemConfigurationUsage(
            application.workspaceId,
            configuration,
            target.scopeId,
          )
        },
        completionTransactItems,
        configurationAuditContext,
      )
    }
    return await requireCompletedTemplateApplication(application)
  } catch (error) {
    const current = await automationDependencies.ruleTemplates.getTemplateApplication(application.workspaceId, application.id)
      .catch(() => undefined)
    if (current?.status === 'succeeded') return current
    if (
      current?.status === 'running' &&
      current.revision === application.revision &&
      current.runnerLeaseExpiresAt === application.runnerLeaseExpiresAt
    ) {
      await saveTemplateApplicationFailureState(current, error).catch(() => undefined)
    }
    throw error
  }
}

/** Remaps explicit Work Item Types from a replaced primary Workflow to its template Workflow. */
function remapWorkItemTypeWorkflowReferences(
  workItemTypes: WorkItemConfiguration['workItemTypes'],
  replacedWorkflowId: string,
  replacementWorkflowId: string,
): WorkItemConfiguration['workItemTypes'] {
  if (workItemTypes === undefined || replacedWorkflowId === replacementWorkflowId) {
    return workItemTypes
  }
  return workItemTypes.map((type) => type.defaultWorkflowId === replacedWorkflowId
    ? { ...type, defaultWorkflowId: replacementWorkflowId }
    : type)
}

function assertTemplateApplicationNotFailed(application: AutomationTemplateApplication) {
  if (application.status !== 'failed') return
  throw new AutomationError(
    'conflict',
    application.errorCode ?? 'AutomationTemplateApplicationFailed',
    application.errorMessage ?? 'Template application previously failed.',
  )
}

async function requireCompletedTemplateApplication(application: AutomationTemplateApplication) {
  const completed = await automationDependencies.ruleTemplates.getTemplateApplication(application.workspaceId, application.id)
  if (completed?.status === 'succeeded') return completed
  throw new AutomationError(
    'unavailable',
    'AutomationTemplateApplicationCompletionUnavailable',
    'Template application completion is not yet available.',
    true,
  )
}

async function saveTemplateApplicationFailureState(
  application: AutomationTemplateApplication,
  error: unknown,
) {
  const {
    runnerLeaseExpiresAt: _runnerLeaseExpiresAt,
    result: _result,
    errorCode: _errorCode,
    errorMessage: _errorMessage,
    ...base
  } = application
  const updatedAt = new Date().toISOString()
  if (!isTerminalTemplateApplicationError(error)) {
    await automationDependencies.ruleTemplates.saveTemplateApplication({
      ...base,
      status: 'pending',
      revision: application.revision + 1,
      updatedAt,
    }, application.revision)
    return
  }
  const failed: AutomationTemplateApplication = {
    ...base,
    status: 'failed',
    revision: application.revision + 1,
    errorCode: error.code,
    errorMessage: error.message,
    updatedAt,
  }
  await automationDependencies.ruleTemplates.saveTemplateApplication(failed, application.revision)
}

/**
 * Tells whether a failure ends the template application for good. The applier's authorization
 * changing midway, such as their member version moving on, is not terminal: the application goes
 * back to pending so the next authorized request resumes the remaining Work Items.
 *
 * @param error - Failure of the application run.
 * @returns Whether the application is saved as failed.
 */
function isTerminalTemplateApplicationError(
  error: unknown,
): error is AutomationError | WorkItemConfigurationError | ProjectDataError {
  if (error instanceof AutomationError) return error.category !== 'unavailable' && !error.retryable
  return (error instanceof WorkItemConfigurationError || error instanceof ProjectDataError) &&
    error.status < 500 &&
    error.code !== 'WorkItemAuthorizationChanged'
}

/**
 * Checks that archiving or restoring one Bulk item keeps the Work Item hierarchy whole.
 *
 * A preview passes the other items of the operation, which are left out of the check, so a parent
 * can be previewed together with its children. Applying passes none: the items are ordered so that
 * children are archived before their parent and a parent is restored before its children, and each
 * item checks what the earlier ones committed.
 *
 * @param directoryId - Workspace directory ID.
 * @param target - Work Item being archived or restored.
 * @param archived - True when the item is archived, false when it is restored.
 * @param operationItems - Items counted as already changed; empty when applying.
 * @returns Condition checks to commit with the item's update.
 * @throws AutomationError retryable `conflict` when a child is still active or the parent is archived.
 */
async function prepareBulkArchiveHierarchyConditionChecks(
  directoryId: string,
  target: { teamId: string, workItemId: string },
  archived: boolean,
  operationItems: readonly { teamId: string, workItemId: string }[],
): Promise<WorkItemConfigurationTransactionItems> {
  try {
    return await prepareWorkItemArchiveHierarchyConditionChecks(
      {
        directoryId,
        teamId: target.teamId,
        workItemId: target.workItemId,
        archived,
        sameOperationWorkItemIds: new Set(operationItems
          .filter((item) => item.teamId === target.teamId && item.workItemId !== target.workItemId)
          .map((item) => item.workItemId)),
      },
      workItemDependencies,
    )
  } catch (error) {
    if (error instanceof WorkItemConfigurationError && error.status === 409) {
      // The hierarchy can be fixed without touching this Work Item, and a fixed hierarchy leaves
      // the request and its operation token unchanged. A retryable failure lets the next explicit
      // attempt check the hierarchy again instead of returning the stored failure.
      throw new AutomationError('conflict', error.code, error.message, true)
    }
    throw error
  }
}

/**
 * Turns a failed hierarchy fence of a Bulk archive or restore into a failure an explicit retry re-checks.
 *
 * The fences of an archive or restore are its only configuration condition checks, so a
 * configuration conflict means a relation, a parent, or a child restore changed after the check.
 * That leaves this Work Item and the request unchanged, so a non-retryable failure would be returned
 * again for every later attempt of the same request.
 *
 * @param error - Failure of the Work Item update.
 * @param hierarchyFenced - True when the update carried hierarchy fences.
 * @returns A retryable `conflict` for a hierarchy fence failure, otherwise the error unchanged.
 */
function toBulkArchiveFenceFailure(error: unknown, hierarchyFenced: boolean): unknown {
  if (
    hierarchyFenced &&
    error instanceof ProjectDataError &&
    error.code === 'WorkItemConfigurationRevisionConflict'
  ) {
    return new AutomationError(
      'conflict',
      WORK_ITEM_HIERARCHY_CHANGED_ERROR_CODE,
      'The Work Item hierarchy changed while it was checked. Try again.',
      true,
    )
  }
  return error
}

/**
 * Converts Planning failures into the stable Automation action error contract.
 *
 * @param error - Planning failure raised while preparing one bulk mutation.
 * @param requireScheduleConfirmation - Whether dependency-in-use must become the schedule confirmation contract.
 * @returns Equivalent Automation error with conflict and retryability preserved.
 */
function toBulkAutomationPlanningError(
  error: PlanningError,
  requireScheduleConfirmation = false,
): AutomationError {
  const requiresConfirmation = requireScheduleConfirmation &&
    error.code === 'PlanningWorkItemDependencyInUse'
  return new AutomationError(
    error.status === 409 ? 'conflict' : 'unavailable',
    requiresConfirmation ? 'WorkItemScheduleConfirmationRequired' : error.code,
    requiresConfirmation
      ? 'Preview and explicitly confirm schedule changes for Work Items with dependencies.'
      : error.message,
    error.status >= 500,
  )
}

function createApiBulkOperationAdapter(
  principal: WorkspacePrincipal,
  c: Context,
): BulkOperationAdapter {
  // A service account's bulk edit is not read by a person, so changed text drops an earlier check
  // of external text, as its single Web edit does. A person's bulk edit keeps the check (ADR 0148).
  const credentialTextSource: Pick<UpdateTeamIssueRequestBody, 'textSource'> =
    principal.principalKind === 'service-account' ? { textSource: 'credential' } : {}
  const createBulkMutationContext = (
    metadata: Record<string, unknown>,
    idempotencyKey: string,
  ) => {
    const context = createApiMutationContext(c, principal, metadata, idempotencyKey)
    return {
      ...context,
      requestFingerprint: createRequestFingerprint({
        method: 'POST',
        path: '/internal/automation/bulk-item-mutation',
        body: metadata,
      }),
    }
  }

  const hasBulkMutationAuditProof = async (
    context: MutationAuditContext,
    teamId: string,
    workItemId: string,
    beforeRevision: number,
    afterRevision: number,
  ) => {
    const entityId = createTeamIssueAuditEntityId(teamId, workItemId)
    const eventId = createAuditEventId(
      context,
      'work-item.updated',
      { type: 'work-item', id: entityId },
    )
    const event = await workspaceDependencies.auditEvents.getEvent(principal.directoryId, eventId)
    return isExpectedBulkMutationAuditProof(
      event,
      context,
      principal,
      entityId,
      teamId,
      workItemId,
      beforeRevision,
      afterRevision,
    )
  }

  const loadCurrentItem = async (request: BulkOperationRequest, itemIndex: number) => {
    const item = request.items[itemIndex]
    if (!item) {
      throw new AutomationError('invalid-input', 'BulkOperationTargetMissing', 'Bulk operation target is missing.')
    }
    const context = await requireTeamPermission(principal, item.teamId, 'member')
    const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
      principal.directoryId,
      item.teamId,
      item.workItemId,
      { consistentIssueRead: true, includeEvents: false },
    )
    requireAssignedProjectPermission(
      principal,
      context,
      detail.issue.assignedProjectId,
      'member',
    )
    return { context, detail, item }
  }

  const loadItem = async (request: BulkOperationRequest, itemIndex: number) => {
    const loaded = await loadCurrentItem(request, itemIndex)
    if (loaded.detail.issue.revision !== loaded.item.expectedRevision) {
      throw new AutomationError(
        'conflict',
        'WorkItemRevisionConflict',
        'Work Item changed after it was selected.',
      )
    }
    return loaded
  }

  const prepareAction = async (
    request: BulkOperationRequest,
    itemIndex: number,
    previewsOperation: boolean,
  ) => {
    const loaded = await loadItem(request, itemIndex)
    const { action } = request
    let body: UpdateTeamIssueRequestBody

    if (action.type === 'move') {
      body = normalizeTeamIssueInput(
        {
          assignedProjectId: action.targetProjectId,
          expectedRevision: loaded.item.expectedRevision,
        },
        loaded.context.team,
      )
      requireAssignedProjectPermission(
        principal,
        loaded.context,
        action.targetProjectId,
        'member',
      )
    } else if (action.type === 'archive') {
      let authorizationSnapshot: WorkItemAuthorizationSnapshot | undefined
      if (action.archived) {
        try {
          authorizationSnapshot = await createDependencyFencedWorkItemAuthorizationSnapshot(
            principal,
            loaded.item.teamId,
            loaded.item.workItemId,
          )
        } catch (error) {
          if (error instanceof PlanningError) {
            throw toBulkAutomationPlanningError(error)
          }
          throw error
        }
      }
      // A preview runs before any item is written, so it counts the other items of the operation
      // as already archived or restored. Applying checks what earlier items actually committed.
      const configurationConditionChecks = await prepareBulkArchiveHierarchyConditionChecks(
        principal.directoryId,
        loaded.item,
        action.archived,
        previewsOperation ? request.items : [],
      )
      body = {
        archivedAt: action.archived ? new Date().toISOString() : null,
        archivedBy: action.archived ? principal.userKey : null,
        expectedRevision: loaded.item.expectedRevision,
        configurationConditionChecks,
        ...(authorizationSnapshot ? { authorizationSnapshot } : {}),
      }
    } else if (action.type === 'reassign-member') {
      body = {
        ...createBulkReassignMemberPatch(loaded.detail.issue, action),
        expectedRevision: loaded.item.expectedRevision,
      }
    } else {
      body = normalizeTeamIssueInput(
        {
          ...action.patch,
          expectedRevision: loaded.item.expectedRevision,
        },
        loaded.context.team,
      )
      requireAssignedProjectPermission(
        principal,
        loaded.context,
        readAssignedProjectId(body.assignedProjectId),
        'member',
      )
    }

    const configuration = action.type === 'archive'
      ? undefined
      : await workItemDependencies.workItemConfigurations.getTeamConfiguration(
          principal.directoryId,
          loaded.item.teamId,
        )
    const preparedBody = configuration === undefined
      ? body
      : await prepareConfiguredUpdateWorkItem(
          principal.directoryId,
          loaded.item.teamId,
          loaded.detail.issue,
          body,
          configuration,
          createPersonWorkflowRulePrincipal(principal, loaded.context),
        )
    // Only a member reassignment changes contributors; the successor is fenced in the write.
    const configuredBody = configuration === undefined || action.type !== 'reassign-member'
      ? preparedBody
      : await withBulkReassignMemberFences(
          principal.directoryId,
          preparedBody,
          configuration,
          loaded.detail.issue.contributorAssignments ?? [],
          // The successor is checked even when their existing share absorbs the moved one.
          [action.toMemberUserId],
        )
    if ('assigneeUserId' in configuredBody) {
      await requireActiveWorkspaceAssignee(
        principal.directoryId,
        readTeamIssueAssigneeUserId(configuredBody),
      )
    }
    const changesAssignedProject =
      action.type !== 'archive' &&
      'assignedProjectId' in configuredBody &&
      readAssignedProjectId(configuredBody.assignedProjectId) !==
        loaded.detail.issue.assignedProjectId
    if (
      action.type !== 'archive' &&
      'schedule' in configuredBody &&
      configuredBody.schedule !== undefined &&
      stableDigestStringify(configuredBody.schedule) !==
        stableDigestStringify(loaded.detail.issue.schedule)
    ) {
      try {
        const authorizationSnapshot =
          await createDependencyFencedWorkItemAuthorizationSnapshot(
            principal,
            loaded.item.teamId,
            loaded.item.workItemId,
          )
        return {
          ...loaded,
          body: { ...configuredBody, authorizationSnapshot },
        }
      } catch (error) {
        if (error instanceof PlanningError) {
          throw toBulkAutomationPlanningError(error, true)
        }
        throw error
      }
    }
    if (changesAssignedProject) {
      try {
        const authorizationSnapshot =
          await createPlanningFencedWorkItemAuthorizationSnapshot(principal)
        return {
          ...loaded,
          body: { ...configuredBody, authorizationSnapshot },
        }
      } catch (error) {
        if (error instanceof PlanningError) {
          throw toBulkAutomationPlanningError(error)
        }
        throw error
      }
    }
    return { ...loaded, body: configuredBody }
  }

  const canAttemptResponseLossRecovery = (error: unknown) => {
    const failure = normalizeAutomationActionFailure(error)
    return failure.retryable || failure.code === 'WorkItemRevisionConflict' ||
      failure.code === 'ConditionalCheckFailedException'
  }

  const recoverAppliedItem = async (
    request: BulkOperationRequest,
    itemIndex: number,
    checkpoint: BulkOperationItemResult,
  ) => {
    if (!checkpoint.undoPayload) return undefined
    const loaded = await loadCurrentItem(request, itemIndex)
    const resultingRevision = loaded.item.expectedRevision + 1
    if (
      loaded.detail.issue.revision !== resultingRevision ||
      !isBulkActionApplied(loaded.detail.issue, request.action)
    ) return undefined
    const metadata = { bulkAction: request.action, item: loaded.item }
    const context = createBulkMutationContext(
      metadata,
      createBulkItemMutationIdempotencyKey(
        request,
        itemIndex,
        'apply',
        principal.userKey,
      ),
    )
    if (!await hasBulkMutationAuditProof(
      context,
      loaded.item.teamId,
      loaded.item.workItemId,
      loaded.item.expectedRevision,
      resultingRevision,
    )) return undefined
    return {
      resultingRevision,
      undoPayload: structuredClone(checkpoint.undoPayload),
    }
  }

  const recoverUndoneItem = async (
    operation: BulkOperation,
    itemIndex: number,
    request: BulkOperationRequest,
    item: BulkOperationItemResult,
  ) => {
    if (!item.undoPayload || item.resultingRevision === undefined) return undefined
    const loaded = await loadCurrentItem(request, 0)
    const resultingRevision = item.resultingRevision + 1
    if (
      loaded.detail.issue.revision !== resultingRevision ||
      !(operation.action.type === 'reassign-member'
        // A restored merged share gets a new assignment ID, so contributors compare by value.
        ? isBulkReassignMemberUndoApplied(loaded.detail.issue, item.undoPayload)
        : isAutomationPatchApplied(
            loaded.detail.issue,
            withoutBulkUndoActualDates(item.undoPayload),
          ))
    ) return undefined
    const metadata = {
      bulkOperationId: operation.id,
      itemIndex,
      undo: true,
    }
    const context = createBulkMutationContext(
      metadata,
      createBulkUndoMutationIdempotencyKey(operation, itemIndex),
    )
    if (!await hasBulkMutationAuditProof(
      context,
      item.teamId,
      item.workItemId,
      item.resultingRevision,
      resultingRevision,
    )) return undefined
    return { resultingRevision }
  }

  return {
    async orderItems(request) {
      return request.action.type === 'archive'
        ? await orderBulkArchiveItems(
            request.items,
            request.action.archived,
            async (teamId, workItemId) => {
              const related = await workItemDependencies.workItemConfigurations.listRelations(
                principal.directoryId,
                teamId,
                workItemId,
                { types: ['parent'] },
              )
              return related.relations.find((relation) =>
                relation.sourceWorkItemId === workItemId && relation.type === 'parent'
              )?.targetWorkItemId
            },
          )
        : request.items.map((_, index) => index)
    },
    async preview(request, itemIndex) {
      const prepared = await prepareAction(request, itemIndex, true)
      return {
        allowed: true,
        undoPayload: createBulkUndoPayload(request.action, prepared.detail.issue),
      }
    },
    async apply(request, itemIndex, checkpoint) {
      let prepared: Awaited<ReturnType<typeof prepareAction>>
      try {
        prepared = await prepareAction(request, itemIndex, false)
      } catch (error) {
        const recovered = canAttemptResponseLossRecovery(error)
          ? await recoverAppliedItem(request, itemIndex, checkpoint)
          : undefined
        if (recovered) return recovered
        throw error
      }
      let response: UpdateTeamIssueResponse
      try {
        const mutationContext = createBulkMutationContext(
          { bulkAction: request.action, item: prepared.item },
          createBulkItemMutationIdempotencyKey(
            request,
            itemIndex,
            'apply',
            principal.userKey,
          ),
        )
        // An archived Work Item leaves active use, so its agent claim is released in the same write.
        const agentRunTransactItems = request.action.type === 'archive' && request.action.archived
          ? await createAgentRunReleaseOnRemovalItems(
              principal,
              prepared.item.teamId,
              prepared.item.workItemId,
              mutationContext,
              new Date(),
              'Agent Run was released because its Work Item was archived.',
            )
          : undefined
        response = await workItemDependencies.teamIssues.updateTeamIssue(
          principal.directoryId,
          prepared.item.teamId,
          prepared.item.workItemId,
          {
            ...prepared.body,
            ...(agentRunTransactItems ? { agentRunTransactItems } : {}),
            ...credentialTextSource,
          },
          principal.userKey,
          mutationContext,
        )
      } catch (error) {
        const recovered = canAttemptResponseLossRecovery(error)
          ? await recoverAppliedItem(request, itemIndex, checkpoint)
          : undefined
        if (recovered) return recovered
        throw toBulkArchiveFenceFailure(error, request.action.type === 'archive')
      }
      await projectWorkItemMutationSearchDocumentBestEffort(
        principal.directoryId,
        response.issue,
        'bulk Work Item update',
      )
      return {
        resultingRevision: response.issue.revision,
        undoPayload: structuredClone(checkpoint.undoPayload),
      }
    },
    async undo(operation, itemIndex) {
      const item = operation.items[itemIndex]
      if (!item?.undoPayload || item.resultingRevision === undefined) {
        throw new AutomationError('conflict', 'BulkUndoUnavailable', 'Bulk operation item cannot be undone.')
      }
      const request: BulkOperationRequest = {
        workspaceId: operation.workspaceId,
        action: operation.action,
        items: [{
          teamId: item.teamId,
          workItemId: item.workItemId,
          expectedRevision: item.resultingRevision,
        }],
      }
      let loaded: Awaited<ReturnType<typeof loadItem>>
      try {
        loaded = await loadItem(request, 0)
      } catch (error) {
        const recovered = canAttemptResponseLossRecovery(error)
          ? await recoverUndoneItem(operation, itemIndex, request, item)
          : undefined
        if (recovered) return recovered
        throw error
      }
      const undoInput: Record<string, unknown> = {
        ...item.undoPayload,
        expectedRevision: item.resultingRevision,
      }
      const actualDateRequest = readWorkItemActualDateCorrection(undoInput)
      const body = actualDateRequest.body as UpdateTeamIssueRequestBody
      const normalizedBody = operation.action.type === 'archive'
        ? body
        : normalizeTeamIssueInput(body, loaded.context.team)
      if ('assignedProjectId' in normalizedBody) {
        requireAssignedProjectPermission(
          principal,
          loaded.context,
          readAssignedProjectId(normalizedBody.assignedProjectId),
          'member',
        )
      }
      const undoConfiguration = operation.action.type === 'archive'
        ? undefined
        : await workItemDependencies.workItemConfigurations.getTeamConfiguration(
            principal.directoryId,
            item.teamId,
          )
      const preparedUndoBody = undoConfiguration === undefined
        ? normalizedBody
        : await prepareConfiguredUpdateWorkItem(
            principal.directoryId,
            item.teamId,
            loaded.detail.issue,
            normalizedBody,
            undoConfiguration,
            createPersonWorkflowRulePrincipal(principal, loaded.context),
          )
      // A share the handover merged away comes back under its own ID with its own role, and every
      // member brought back is checked as newly assigned.
      const removedShares = operation.action.type === 'reassign-member' &&
        isStoredContributorAssignmentList(item.undoPayload.contributorAssignments)
        ? listBulkReassignMemberRemovedShares(item.undoPayload.contributorAssignments, loaded.detail.issue)
        : []
      const restoredOwner = typeof item.undoPayload.assigneeUserId === 'string' &&
        item.undoPayload.assigneeUserId.trim().toLowerCase() !==
          loaded.detail.issue.assigneeUserId.trim().toLowerCase()
        ? [item.undoPayload.assigneeUserId.trim().toLowerCase()]
        : []
      const configuredBody = undoConfiguration === undefined || operation.action.type !== 'reassign-member'
        ? preparedUndoBody
        : await withBulkReassignMemberFences(
            principal.directoryId,
            preparedUndoBody,
            undoConfiguration,
            [...(loaded.detail.issue.contributorAssignments ?? []), ...removedShares],
            // The owner it gives the Work Item back to must stay active until the write commits.
            [
              ...restoredOwner,
              ...removedShares.flatMap((share) => share.memberUserId === undefined ? [] : [share.memberUserId]),
            ],
          )
      if ('assigneeUserId' in configuredBody) {
        await requireActiveWorkspaceAssignee(
          principal.directoryId,
          readTeamIssueAssigneeUserId(configuredBody),
        )
      }
      const changesSchedule = 'schedule' in configuredBody &&
        configuredBody.schedule !== undefined &&
        stableDigestStringify(configuredBody.schedule) !==
          stableDigestStringify(loaded.detail.issue.schedule)
      const changesAssignedProject = 'assignedProjectId' in configuredBody &&
        readAssignedProjectId(configuredBody.assignedProjectId) !==
          loaded.detail.issue.assignedProjectId
      const restoresArchive = typeof configuredBody.archivedAt === 'string'
      // One instant dates both the prediction and the write, so a day boundary between them
      // cannot change the restored completion date.
      const actualDateTransitionAt = new Date().toISOString()
      const actualDateCorrection = actualDateRequest.correction
        ? await resolveBulkUndoActualDateCorrection(
            principal,
            loaded,
            configuredBody,
            actualDateRequest.correction,
            actualDateTransitionAt,
          )
        : undefined
      // Undoing an archive restores the Work Item and undoing a restore archives it again, so the
      // undo keeps the hierarchy whole the same way the operation itself did. Undo runs the items
      // in reverse apply order, so it checks what earlier undone items actually committed.
      const archiveHierarchyConditionChecks = operation.action.type === 'archive'
        ? await prepareBulkArchiveHierarchyConditionChecks(
            principal.directoryId,
            item,
            restoresArchive,
            [],
          )
        : []
      let mutationBody: UpdateTeamIssueRequestBody = {
        ...configuredBody,
        ...(archiveHierarchyConditionChecks.length > 0
          ? { configurationConditionChecks: archiveHierarchyConditionChecks }
          : {}),
        ...(actualDateRequest.correction ? { actualDateTransitionAt } : {}),
        ...(actualDateCorrection ? { actualDateCorrection } : {}),
      }
      if (changesSchedule || restoresArchive || changesAssignedProject) {
        try {
          mutationBody = {
            ...mutationBody,
            authorizationSnapshot:
              changesSchedule || restoresArchive
                ? await createDependencyFencedWorkItemAuthorizationSnapshot(
                    principal,
                    item.teamId,
                    item.workItemId,
                  )
                : await createPlanningFencedWorkItemAuthorizationSnapshot(principal),
          }
        } catch (error) {
          if (error instanceof PlanningError) {
            throw new AutomationError(
              error.status === 409 ? 'conflict' : 'unavailable',
              changesSchedule && error.code === 'PlanningWorkItemDependencyInUse'
                ? 'WorkItemScheduleConfirmationRequired'
                : error.code,
              changesSchedule && error.code === 'PlanningWorkItemDependencyInUse'
                ? 'Preview and explicitly confirm schedule changes for Work Items with dependencies.'
                : error.message,
              error.status >= 500,
            )
          }
          throw error
        }
      }
      let response: UpdateTeamIssueResponse
      try {
        response = await workItemDependencies.teamIssues.updateTeamIssue(
          principal.directoryId,
          item.teamId,
          item.workItemId,
          { ...mutationBody, ...credentialTextSource },
          principal.userKey,
          createBulkMutationContext(
            {
              bulkOperationId: operation.id,
              itemIndex,
              undo: true,
            },
            createBulkUndoMutationIdempotencyKey(operation, itemIndex),
          ),
        )
      } catch (error) {
        const recovered = canAttemptResponseLossRecovery(error)
          ? await recoverUndoneItem(operation, itemIndex, request, item)
          : undefined
        if (recovered) return recovered
        throw toBulkArchiveFenceFailure(error, archiveHierarchyConditionChecks.length > 0)
      }
      await projectWorkItemMutationSearchDocumentBestEffort(
        principal.directoryId,
        response.issue,
        'bulk Work Item undo',
      )
      return { resultingRevision: response.issue.revision }
    },
  }
}

const workflowStatusCategories: readonly WorkflowStatusCategory[] = [
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
]

/**
 * Decides how a Bulk status undo restores the actual dates captured before the Bulk edit.
 *
 * The reverse status change already restores the dates in most cases, and then no correction is sent.
 * Otherwise a manager restores the captured dates as a correction. Anyone else may still undo when
 * only the actual start date differs, but not when the undo would replace a recorded completion date.
 *
 * @param principal - Principal undoing the Bulk operation.
 * @param loaded - Current Work Item and Team context, read for the undo.
 * @param configuredBody - Undo body after the Work Item configuration resolved the target status.
 * @param captured - Actual dates captured before the Bulk edit; null means no date.
 * @param transitionAt - Instant that dates the undo's status transition, also sent with the write.
 * @returns The correction to send with the undo, or undefined when none is needed.
 * @throws AutomationError when a non-manager undo would lose a recorded completion date.
 */
async function resolveBulkUndoActualDateCorrection(
  principal: Parameters<typeof requireWorkItemActualDateCorrectionPermission>[0],
  loaded: {
    context: Parameters<typeof requireWorkItemActualDateCorrectionPermission>[2]
    detail: { issue: TeamIssueResponseItem }
    item: { teamId: string }
  },
  configuredBody: UpdateTeamIssueRequestBody,
  captured: { actualStartDate?: string | null, actualEndDate?: string | null },
  transitionAt: string,
): Promise<{ actualStartDate: string | null, actualEndDate: string | null } | undefined> {
  const current = loaded.detail.issue
  const before = {
    actualStartDate: captured.actualStartDate ?? null,
    actualEndDate: captured.actualEndDate ?? null,
  }
  const nextStatusCategory = workflowStatusCategories.find((category) =>
    category === configuredBody.statusCategory
  ) ?? current.statusCategory
  const reversed = applyWorkItemStatusTransitionToActualDates(
    {
      ...(current.actualStartDate ? { actualStartDate: current.actualStartDate } : {}),
      ...(current.actualEndDate ? { actualEndDate: current.actualEndDate } : {}),
    },
    current.statusCategory,
    nextStatusCategory,
    // The write records the date in the calendar of the schedule the undo restores.
    workItemScheduleInstantToLocalDate(
      transitionAt,
      readBulkUndoRestoredSchedule(configuredBody, current).calendarPolicy,
    ),
  )
  const reversedEnd = reversed.actualEndDate ?? null
  if (
    (reversed.actualStartDate ?? null) === before.actualStartDate &&
    reversedEnd === before.actualEndDate
  ) return undefined
  try {
    await requireWorkItemActualDateCorrectionPermission(
      principal,
      loaded.item.teamId,
      loaded.context,
      current.assignedProjectId,
    )
    return before
  } catch (error) {
    if (!(error instanceof ProjectDataError) || error.status !== 403) throw error
  }
  if (reversedEnd === before.actualEndDate) return undefined
  throw new AutomationError(
    'conflict',
    'BulkUndoUnavailable',
    'Undoing this status change would replace the recorded actual end date. Ask a Project or Team manager to undo it.',
  )
}

/**
 * Reads the schedule a Bulk undo leaves on the Work Item.
 *
 * @param configuredBody - Undo body after the Work Item configuration resolved it.
 * @param current - Current Work Item.
 * @returns The restored schedule, or the current one when the undo does not restore a valid schedule.
 */
function readBulkUndoRestoredSchedule(
  configuredBody: UpdateTeamIssueRequestBody,
  current: TeamIssueResponseItem,
) {
  if (!('schedule' in configuredBody) || configuredBody.schedule === undefined) return current.schedule
  try {
    return normalizeWorkItemSchedule(configuredBody.schedule)
  } catch {
    // An invalid schedule fails the write itself, so the prediction falls back to the current one.
    return current.schedule
  }
}

function isExpectedBulkMutationAuditProof(
  event: AuditEventV1 | undefined,
  context: MutationAuditContext,
  principal: WorkspacePrincipal,
  entityId: string,
  teamId: string,
  workItemId: string,
  beforeRevision: number,
  afterRevision: number,
) {
  return event?.directoryId === principal.directoryId &&
    event.workspaceId === principal.directoryId &&
    event.eventType === 'work-item.updated' &&
    event.action === 'updated' &&
    event.idempotencyKeyHash === context.idempotencyKeyHash &&
    event.requestFingerprint === context.requestFingerprint &&
    event.actor.id === principal.actorId &&
    event.actor.kind === 'user' &&
    event.actorUserId === principal.actorId &&
    event.entity.type === 'work-item' &&
    event.entity.id === entityId &&
    event.entityType === 'work-item' &&
    event.entityId === entityId &&
    event.target.type === 'work-item' &&
    event.target.id === entityId &&
    event.targetType === 'work-item' &&
    event.targetId === entityId &&
    event.metadata?.adapter === 'canonical-work-item' &&
    event.metadata.actorMemberKey === principal.userKey &&
    event.metadata.teamId === teamId &&
    event.metadata.issueId === workItemId &&
    event.metadata.beforeRevision === beforeRevision &&
    event.metadata.afterRevision === afterRevision
}

/**
 * Creates a deterministic mutation key for one Bulk apply item.
 *
 * @param request - Canonical Bulk operation request.
 * @param itemIndex - Zero-based item index.
 * @param phase - Mutation phase bound to the key.
 * @param actorMemberKey - Member executing the mutation.
 * @returns A stable idempotency key.
 */
export function createBulkItemMutationIdempotencyKey(
  request: BulkOperationRequest,
  itemIndex: number,
  phase: 'apply',
  actorMemberKey: string,
) {
  const item = request.items[itemIndex]
  return `bulk_${createHash('sha256').update(JSON.stringify({
    action: request.action,
    item,
    phase,
    actorMemberKey,
    workspaceId: request.workspaceId,
  })).digest('hex')}`
}

function createBulkUndoMutationIdempotencyKey(
  operation: BulkOperation,
  itemIndex: number,
) {
  return `bulk_${createHash('sha256').update(JSON.stringify({
    itemIndex,
    operationId: operation.id,
    phase: 'undo',
    workspaceId: operation.workspaceId,
  })).digest('hex')}`
}

function createBulkUndoPayload(
  action: BulkOperationRequest['action'],
  issue: TeamIssueResponseItem,
): Record<string, AutomationValue> {
  if (action.type === 'reassign-member') return createBulkReassignMemberUndoPayload(issue, action)
  if (action.type === 'move') {
    return { assignedProjectId: issue.assignedProjectId ?? null }
  }
  if (action.type === 'archive') {
    return {
      archivedAt: issue.archivedAt ?? null,
      archivedBy: issue.archivedBy ?? null,
    }
  }
  const snapshot: Record<string, AutomationValue> = {}
  const issueValues = issue as unknown as Record<string, AutomationValue | undefined>
  for (const field of Object.keys(action.patch)) {
    if (bulkEditableWorkItemFields.has(field)) {
      snapshot[field] = issueValues[field] ?? null
    }
  }
  if ('workflowStatusId' in action.patch) {
    // A status change can record or clear actual dates, so Undo keeps the dates it must restore.
    snapshot.actualStartDate = issue.actualStartDate ?? null
    snapshot.actualEndDate = issue.actualEndDate ?? null
  }
  return snapshot
}

/**
 * Removes the actual date snapshot from a Bulk undo payload.
 *
 * @param payload - Stored Bulk undo payload.
 * @returns The payload fields that the undo writes as ordinary Work Item fields.
 */
function withoutBulkUndoActualDates(
  payload: Record<string, AutomationValue>,
): Record<string, AutomationValue> {
  const { actualStartDate: _start, actualEndDate: _end, ...fields } = payload
  return fields
}

/**
 * Adds a member handover's contributor change and the membership fences of the members it gives
 * work to.
 *
 * Each of `members` must stay an active non-guest member until the write commits, whether they
 * take ownership, a share, or both. A member who holds a share afterwards is already fenced by
 * the contributor change; every other member, such as a new or restored owner, gets one fence
 * here.
 *
 * @param directoryId - Workspace directory ID.
 * @param body - Configured update body.
 * @param configuration - Team configuration that defines the job roles.
 * @param existing - Contributors treated as already stored on the Work Item.
 * @param members - Normalized members the handover or its undo gives work to.
 * @returns The update body with the contributor change and every membership fence.
 */
async function withBulkReassignMemberFences<Body extends UpdateTeamIssueRequestBody>(
  directoryId: string,
  body: Body,
  configuration: Awaited<ReturnType<typeof workItemDependencies.workItemConfigurations.getTeamConfiguration>>,
  existing: NonNullable<TeamIssueResponseItem['contributorAssignments']>,
  members: readonly string[],
): Promise<Body> {
  const change = await readContributorAssignmentChange(directoryId, body, configuration, existing, {
    fencedMembers: members,
  })
  const fields = withContributorAssignmentChange(body, change)
  const sharedMembers = new Set((change?.contributorAssignments ?? []).flatMap((assignment) =>
    assignment.memberUserId === undefined ? [] : [assignment.memberUserId]))
  const unfencedMembers = [...new Set(members)].filter((member) => !sharedMembers.has(member))
  if (unfencedMembers.length === 0) return { ...body, ...fields }
  const memberFences = await Promise.all(unfencedMembers.map((member) => createActiveMemberFence(directoryId, member)))
  return {
    ...body,
    ...fields,
    authorizationConditionChecks: [
      ...(fields.authorizationConditionChecks ?? body.authorizationConditionChecks ?? []),
      ...memberFences,
    ],
  }
}

function isBulkActionApplied(
  issue: TeamIssueResponseItem,
  action: BulkOperationRequest['action'],
) {
  if (action.type === 'edit') return isAutomationPatchApplied(issue, action.patch)
  if (action.type === 'reassign-member') return isBulkReassignMemberApplied(issue, action)
  if (action.type === 'move') {
    return automationValuesEqual(issue.assignedProjectId ?? null, action.targetProjectId)
  }
  return action.archived
    ? Boolean(issue.archivedAt) && issue.archivedBy !== undefined
    : issue.archivedAt === undefined && issue.archivedBy === undefined
}

const bulkEditableWorkItemFields = new Set([
  'assignedProjectId',
  'assigneeUserId',
  'customFieldValues',
  'description',
  'priority',
  'schedule',
  'title',
  'workflowStatusId',
])

const automationEditableWorkItemFields = new Set([
  ...bulkEditableWorkItemFields,
  'typeChangeResolution',
  'workItemTypeId',
])

/**
 * Creates the action executor used by the durable Automation engine.
 *
 * @param dependencies - Explicit Automation action ports; API routes use request-bound defaults.
 * @returns An executor for one Automation action at a time.
 */
export function createAutomationActionExecutor(
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
): AutomationActionExecutor {
  return {
    async execute(action, context) {
      assertAutomationActionWithinOwnerTeam(action, context)
      switch (action.type) {
        case 'assign':
          await executeAutomationWorkItemUpdate(
            { assigneeUserId: action.assigneeMemberKey },
            context,
            dependencies,
          )
          return
        case 'move':
          await executeAutomationWorkItemUpdate(
            { assignedProjectId: action.targetProjectId },
            context,
            dependencies,
          )
          return
        case 'update':
          await executeAutomationWorkItemUpdate(action.patch, context, dependencies)
          return
        case 'create':
          await executeAutomationWorkItemCreate(action, context, dependencies)
          return
        case 'comment':
          await executeAutomationComment(action.body, context, dependencies)
          return
        case 'notify':
          await emitAutomationOutboxEvent(
            'automation.notification.requested',
            action.title,
            readAutomationNotificationRecipients(action, context),
            context,
            { body: action.body ?? '' },
            dependencies,
          )
          return
        case 'approval':
          await executeAutomationApproval(action, context, dependencies)
          return
        case 'webhook':
          await deliverAutomationWebhook(action, context)
      }
    },
  }
}

/**
 * Rejects an action of a Team-owned execution that reaches outside its Team.
 *
 * The rule was checked when it was saved; this check holds for executions that resume a pinned
 * version and for events whose Work Item belongs to another Team. Create actions check their
 * resolved Team when the template and values are merged.
 *
 * @param action - Action about to run.
 * @param context - Durable Automation execution context carrying the pinned owner Team.
 * @throws AutomationError when the action would change another Team or call out of the Workspace.
 */
function assertAutomationActionWithinOwnerTeam(
  action: AutomationAction,
  context: AutomationActionExecutionContext,
) {
  const ownerTeamId = context.execution.ownerTeamId
  if (ownerTeamId === undefined) return
  switch (action.type) {
    case 'webhook':
      throw teamScopeViolation('A Team rule cannot call an outbound webhook.')
    case 'assign':
    case 'move':
    case 'update':
    case 'comment':
    case 'approval': {
      const target = readOptionalAutomationWorkItemTarget(context.event)
      if (target && target.teamId !== ownerTeamId) {
        throw teamScopeViolation('A Team rule can only change Work Items of its own Team.')
      }
      return
    }
    case 'create':
    case 'notify':
      return
  }
}

/**
 * Applies a validated Automation patch to one canonical Work Item.
 *
 * @param patch - Automation field values to apply.
 * @param context - Durable Automation execution context.
 * @param dependencies - Ports used by the update workflow.
 * @returns A promise that resolves after persistence and projection.
 */
async function executeAutomationWorkItemUpdate(
  patch: Record<string, AutomationValue>,
  context: AutomationActionExecutionContext,
  dependencies: AutomationActionExecutorDependencies,
) {
  const target = readAutomationWorkItemTarget(context.event)
  const detail = await dependencies.teamIssues.getTeamIssueDetail(
    context.execution.workspaceId,
    target.teamId,
    target.workItemId,
    { consistentIssueRead: true, includeEvents: false },
  )
  const unsafeFields = Object.keys(patch).filter((field) => !automationEditableWorkItemFields.has(field))
  if (unsafeFields.length > 0) {
    throw new AutomationError(
      'invalid-input',
      'AutomationUpdateFieldUnsupported',
      `Automation cannot update fields: ${unsafeFields.join(', ')}.`,
    )
  }
  const body = {
    ...patch,
    expectedRevision: detail.issue.revision,
  } as UpdateTeamIssueRequestBody
  const team = await requireAutomationTeam(
    context.execution.workspaceId,
    target.teamId,
    dependencies,
  )
  const configuredBody = await prepareConfiguredUpdateWorkItem(
    context.execution.workspaceId,
    target.teamId,
    detail.issue,
    normalizeTeamIssueInput(body, team),
    await dependencies.workItemConfigurations.getTeamConfiguration(
      context.execution.workspaceId,
      target.teamId,
    ),
    AUTOMATION_WORKFLOW_RULE_PRINCIPAL,
    { relationDependencies: dependencies },
  )
  if ('assigneeUserId' in configuredBody) {
    await requireActiveWorkspaceAssignee(
      context.execution.workspaceId,
      readTeamIssueAssigneeUserId(configuredBody),
      dependencies,
    )
  }
  const changesSchedule =
    'schedule' in configuredBody &&
    configuredBody.schedule !== undefined &&
    stableDigestStringify(configuredBody.schedule) !==
      stableDigestStringify(detail.issue.schedule)
  const changesAssignedProject =
    'assignedProjectId' in configuredBody &&
    readAssignedProjectId(configuredBody.assignedProjectId) !== detail.issue.assignedProjectId
  const planningRevisionFence = changesSchedule
    ? await createAutomationSchedulePlanningRevisionFence(
        context.execution.workspaceId,
        target.teamId,
        target.workItemId,
        dependencies,
      )
    : changesAssignedProject
      ? await createAutomationPlanningRevisionFence(
          context.execution.workspaceId,
          dependencies,
        )
      : undefined
  const mutationContext = createAutomationMutationContext(context, patch)
  let updatedIssue: TeamIssueResponseItem
  try {
    const response = await dependencies.teamIssues.updateTeamIssue(
      context.execution.workspaceId,
      target.teamId,
      target.workItemId,
      {
        ...configuredBody,
        ...(planningRevisionFence ? { planningRevisionFence } : {}),
        // No person reads the text a rule writes, so a changed title or description drops an earlier
        // check of external text, as Public API edits do (ADR 0148).
        textSource: 'credential',
      },
      `automation:${context.execution.ruleId}`,
      mutationContext,
    )
    updatedIssue = response.issue
  } catch (error) {
    const current = await dependencies.teamIssues.getTeamIssueDetail(
      context.execution.workspaceId,
      target.teamId,
      target.workItemId,
      { consistentIssueRead: true, includeEvents: false },
    ).catch(() => undefined)
    const resultingRevision = detail.issue.revision + 1
    if (
      !current ||
      current.issue.revision !== resultingRevision ||
      !isAutomationPatchApplied(current.issue, patch) ||
      !await hasAutomationMutationAuditProof(
        mutationContext,
        target.teamId,
        target.workItemId,
        detail.issue.revision,
        resultingRevision,
        dependencies,
      )
    ) throw error
    updatedIssue = current.issue
  }
  await projectWorkItemSearchDocumentBestEffort(
    context.execution.workspaceId,
    updatedIssue,
    'automation Work Item update',
    undefined,
    dependencies,
  )
}

/**
 * Verifies that one Automation schedule update is isolated and captures its Planning fence.
 *
 * @param workspaceId - Workspace containing the target Work Item.
 * @param teamId - Owning Team identifier.
 * @param workItemId - Team-local Work Item identifier.
 * @param dependencies - Ports used by the Automation execution.
 * @returns Exact Planning revision that must still hold in the update transaction.
 */
async function createAutomationSchedulePlanningRevisionFence(
  workspaceId: string,
  teamId: string,
  workItemId: string,
  dependencies: AutomationActionExecutorDependencies,
) {
  const state = await dependencies.planning.getAuthorizationState(workspaceId)
  if (!Array.isArray(state.workItemDependencies)) {
    throw new AutomationError(
      'unavailable',
      'PlanningWorkItemDependencyStateUnavailable',
      'Work Item dependency state is unavailable for mutation validation.',
      true,
    )
  }
  try {
    requirePlanningWorkItemHasNoScheduleDependencies(
      state.workItemDependencies,
      teamId,
      workItemId,
    )
  } catch (error) {
    if (
      error instanceof PlanningError &&
      error.code === 'PlanningWorkItemDependencyInUse'
    ) {
      throw new AutomationError(
        'conflict',
        'WorkItemScheduleConfirmationRequired',
        'Preview and explicitly confirm schedule changes for Work Items with dependencies.',
      )
    }
    throw error
  }
  return { expectedRevision: state.revision }
}

/**
 * Captures the Planning revision that serializes an Automation Project move with archive.
 *
 * @param workspaceId - Workspace containing the target Work Item.
 * @param dependencies - Ports used by the Automation execution.
 * @returns Exact Planning revision that must still hold in the update transaction.
 */
async function createAutomationPlanningRevisionFence(
  workspaceId: string,
  dependencies: AutomationActionExecutorDependencies,
) {
  const state = await dependencies.planning.getAuthorizationState(workspaceId)
  return { expectedRevision: state.revision }
}

/**
 * Verifies that a recovered Automation update has its deterministic audit proof.
 *
 * @param context - Mutation audit context used by the original write.
 * @param teamId - Owning Team identifier.
 * @param workItemId - Target Work Item identifier.
 * @param beforeRevision - Revision observed before the write.
 * @param afterRevision - Expected revision after the write.
 * @param dependencies - Ports used to read audit state.
 * @returns Whether the matching immutable audit event exists.
 */
async function hasAutomationMutationAuditProof(
  context: MutationAuditContext,
  teamId: string,
  workItemId: string,
  beforeRevision: number,
  afterRevision: number,
  dependencies: AutomationActionExecutorDependencies,
) {
  const entityId = createTeamIssueAuditEntityId(teamId, workItemId)
  const eventId = createAuditEventId(
    context,
    'work-item.updated',
    { type: 'work-item', id: entityId },
  )
  const event = await dependencies.auditEvents.getEvent(context.workspaceId, eventId)
  return event?.directoryId === context.workspaceId &&
    event.workspaceId === context.workspaceId &&
    event.eventType === 'work-item.updated' &&
    event.action === 'updated' &&
    event.idempotencyKeyHash === context.idempotencyKeyHash &&
    event.requestFingerprint === context.requestFingerprint &&
    event.actor.id === context.actor.id &&
    event.actor.kind === 'service' &&
    event.actorUserId === context.actor.id &&
    event.entity.type === 'work-item' &&
    event.entity.id === entityId &&
    event.entityType === 'work-item' &&
    event.entityId === entityId &&
    event.target.type === 'work-item' &&
    event.target.id === entityId &&
    event.targetType === 'work-item' &&
    event.targetId === entityId &&
    event.metadata?.adapter === 'canonical-work-item' &&
    event.metadata.actorMemberKey === context.actor.id &&
    event.metadata.teamId === teamId &&
    event.metadata.issueId === workItemId &&
    event.metadata.beforeRevision === beforeRevision &&
    event.metadata.afterRevision === afterRevision
}

/**
 * Creates one canonical Work Item from an Automation action.
 *
 * @param action - Work Item creation action.
 * @param context - Durable Automation execution context.
 * @param dependencies - Ports used by the creation workflow.
 * @returns A promise that resolves after persistence and projection.
 */
async function executeAutomationWorkItemCreate(
  action: Extract<AutomationAction, { type: 'create' }>,
  context: AutomationActionExecutionContext,
  dependencies: AutomationActionExecutorDependencies,
) {
  const templateVersion = action.templateVersion
  const template = action.templateId && templateVersion !== undefined && Number.isSafeInteger(templateVersion)
    ? await dependencies.automation.getTemplateVersion(
        context.execution.workspaceId,
        action.templateId,
        templateVersion,
      )
    : undefined
  if (action.templateId && (!template || !template.enabled || template.kind !== 'work-item')) {
    throw new AutomationError(
      'conflict',
      'AutomationTemplateUnavailable',
      'The selected Work Item template is unavailable.',
    )
  }
  const values: Record<string, AutomationValue> = {
    ...(template?.kind === 'work-item' ? template.payload : {}),
    ...action.values,
  }
  const ownerTeamId = context.execution.ownerTeamId
  const teamId = readAutomationText(values.teamId) ??
    readAutomationMetadataText(context.event, 'teamId') ??
    ownerTeamId
  if (!teamId) {
    throw new AutomationError('invalid-input', 'AutomationTargetMissing', 'Create action requires a Team ID.')
  }
  if (ownerTeamId !== undefined && teamId !== ownerTeamId) {
    throw teamScopeViolation('A Team definition can only create Work Items in its own Team.')
  }
  const body = createAutomationWorkItemCreateBody(
    values,
    `${context.execution.id}_create_${context.actionIndex}`,
  )
  const team = await requireAutomationTeam(
    context.execution.workspaceId,
    teamId,
    dependencies,
  )
  const normalizedBody = normalizeTeamIssueInput(body, team)
  const newWorkItemProjectFence = await requireAssignedProjectAcceptsNewWorkItems(
    context.execution.workspaceId,
    team,
    readAssignedProjectId(normalizedBody.assignedProjectId),
    dependencies.projectDirectory,
  )
  const configuration = await dependencies.workItemConfigurations.getTeamConfiguration(
    context.execution.workspaceId,
    teamId,
  )
  const automationProjectId = readAssignedProjectId(normalizedBody.assignedProjectId)
  const configuredBody = await prepareConfiguredCreateWorkItem(
    context.execution.workspaceId,
    teamId,
    {
      ...normalizedBody,
      // A schedule that follows the shared calendar takes the Team or Project one (ADR 0058).
      schedule: await applySharedCalendarToNewSchedule(
        context.execution.workspaceId,
        { teamId, ...(automationProjectId ? { projectId: automationProjectId } : {}) },
        normalizedBody.schedule,
        dependencies.workCalendarSources,
      ),
    },
    configuration,
    AUTOMATION_WORKFLOW_RULE_PRINCIPAL,
  )
  const assignee = readTeamIssueAssigneeUserId(configuredBody)
  await requireActiveWorkspaceAssignee(
    context.execution.workspaceId,
    assignee,
    dependencies,
  )
  // Template contributors are checked like any create: current job roles, active members fenced in the write.
  const contributorChange = await readContributorAssignmentChange(
    context.execution.workspaceId,
    configuredBody,
    configuration,
    [],
    { dependencies },
  )
  const response = await dependencies.teamIssues.createTeamIssue(
    context.execution.workspaceId,
    teamId,
    {
      ...configuredBody,
      ...withContributorAssignmentChange(configuredBody, contributorChange),
      acceptanceCriteria: readNewWorkItemAcceptanceCriteria(configuredBody.acceptanceCriteria, 'automation'),
      ...newWorkItemProjectFence,
    },
    `automation:${context.execution.ruleId}`,
    createAutomationMutationContext(context, values),
  )
  await projectWorkItemSearchDocumentBestEffort(
    context.execution.workspaceId,
    response.issue,
    'automation Work Item creation',
    [],
    dependencies,
  )
}

/**
 * Loads the active Team targeted by an Automation definition.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param teamId - Target Team identifier.
 * @param dependencies - Ports used to read directory state.
 * @returns The active Team directory entry.
 */
async function requireAutomationTeam(
  workspaceId: string,
  teamId: string,
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
) {
  const directory = await dependencies.projectDirectory.getProjectDirectory(
    workspaceId,
    'en',
    true,
  )
  const team = directory.teams.find((candidate) => candidate.id === teamId)
  if (!team) {
    throw new AutomationError(
      'conflict',
      'AutomationTeamUnavailable',
      'The selected Work Item Team is unavailable.',
    )
  }
  return team
}

/**
 * Creates a durable Work Item approval from an Automation action.
 *
 * @param action - Approval action definition.
 * @param context - Durable Automation execution context.
 * @param dependencies - Ports used by the approval workflow.
 * @returns A promise that resolves after the approval is persisted.
 */
async function executeAutomationApproval(
  action: Extract<AutomationAction, { type: 'approval' }>,
  context: AutomationActionExecutionContext,
  dependencies: AutomationActionExecutorDependencies,
) {
  const target = readAutomationWorkItemTarget(context.event)
  const detail = await dependencies.teamIssues.getTeamIssueDetail(
    context.execution.workspaceId,
    target.teamId,
    target.workItemId,
    { consistentIssueRead: true, includeEvents: false },
  )
  const team = await requireAutomationTeam(
    context.execution.workspaceId,
    target.teamId,
    dependencies,
  )
  if (
    detail.issue.assignedProjectId &&
    !team.projects.some((project) => project.id === detail.issue.assignedProjectId)
  ) {
    throw new AutomationError(
      'conflict',
      'AutomationApprovalTargetUnavailable',
      'The approval Work Item project is not active in its owner Team.',
    )
  }
  const reviewerMemberKeys = action.reviewerMemberKeys.map((memberKey) => memberKey.trim().toLowerCase())
  await requireApprovalReviewers(
    context.execution.workspaceId,
    target.teamId,
    detail.issue.assignedProjectId,
    reviewerMemberKeys,
    dependencies,
  )
  if (action.completionStatusId) {
    await validateFileApprovalCompletionTransition(
      context.execution.workspaceId,
      target.teamId,
      detail.issue,
      action.completionStatusId,
      dependencies,
    )
  }
  const executionStartedAtEpoch = Date.parse(context.execution.startedAt)
  if (!Number.isFinite(executionStartedAtEpoch)) {
    throw new AutomationError(
      'unavailable',
      'AutomationExecutionStateInvalid',
      'Automation execution start time is invalid.',
    )
  }
  const input = {
    reviewerMemberKeys,
    dueAt: new Date(executionStartedAtEpoch + action.dueInHours * 3_600_000).toISOString(),
    ...(action.completionStatusId ? { completionTransition: action.completionStatusId } : {}),
  }
  await dependencies.fileProofing.createWorkItemApproval(
    {
      workspaceId: context.execution.workspaceId,
      teamId: target.teamId,
      kind: 'work-item',
      issueId: target.workItemId,
      ...(detail.issue.assignedProjectId
        ? { projectId: detail.issue.assignedProjectId }
        : {}),
    },
    {
      memberKey: `automation:${context.execution.ruleId}`,
      kind: 'service',
      guest: false,
      canWrite: true,
      canManage: true,
    },
    input,
    createAutomationMutationContext(context, {
      subjectType: 'work-item',
      teamId: target.teamId,
      workItemId: target.workItemId,
      ...input,
    }),
  )
}

/**
 * Appends one idempotent Automation comment to a Work Item.
 *
 * @param body - Validated comment body.
 * @param context - Durable Automation execution context.
 * @param dependencies - Ports used by the comment workflow.
 * @returns A promise that resolves after the comment is persisted.
 */
async function executeAutomationComment(
  body: string,
  context: AutomationActionExecutionContext,
  dependencies: AutomationActionExecutorDependencies,
) {
  const target = readAutomationWorkItemTarget(context.event)
  const entityKey = createWorkItemCollaborationEntityKey(
    context.execution.workspaceId,
    target.teamId,
    target.workItemId,
  )
  const auditContext = createAutomationMutationContext(context, { body })
  const commentId = createAutomationCommentId(context.execution.id, context.actionIndex)
  const replay = await dependencies.collaboration.getCommentMutationReplay({
    entityKey,
    auditContext,
    commentId,
  })
  if (replay) {
    const expectedActorMemberKey = `automation:${context.execution.ruleId}`.toLowerCase()
    if (
      replay.authorMemberKey !== expectedActorMemberKey ||
      replay.bodyMarkdown !== body
    ) {
      throw new AutomationError(
        'conflict',
        'AutomationCommentIdempotencyConflict',
        'The Automation comment action was reused with different input.',
      )
    }
    return
  }

  const team = await requireAutomationTeam(
    context.execution.workspaceId,
    target.teamId,
    dependencies,
  )
  const detail = await dependencies.teamIssues.getTeamIssueDetail(
    context.execution.workspaceId,
    target.teamId,
    target.workItemId,
    { consistentIssueRead: true, includeEvents: false },
  )
  if (
    detail.issue.assignedProjectId &&
    !team.projects.some((project) => project.id === detail.issue.assignedProjectId)
  ) {
    throw new AutomationError(
      'conflict',
      'AutomationCommentTargetUnavailable',
      'The comment Work Item project is not active in its owner Team.',
    )
  }
  const createActiveReferenceConditionChecks = dependencies.projectDirectory
    .createActiveReferenceConditionChecks
  if (!createActiveReferenceConditionChecks) {
    throw new AutomationError(
      'unavailable',
      'AutomationCommentAuthorizationUnavailable',
      'Comment authorization fencing is unavailable.',
      true,
    )
  }
  let authorizationConditionChecks: CollaborationAuthorizationConditionCheck[]
  try {
    authorizationConditionChecks = readCollaborationAuthorizationConditionChecks(
      await createActiveReferenceConditionChecks.call(
        dependencies.projectDirectory,
        context.execution.workspaceId,
        target.teamId,
        detail.issue.assignedProjectId,
      ),
    )
  } catch (error) {
    if (error instanceof ProjectDataError) {
      throw new AutomationError(
        'conflict',
        'AutomationCommentTargetUnavailable',
        'The comment Work Item Team or Project is no longer active.',
      )
    }
    throw error
  }
  const projectEntityKey = detail.issue.assignedProjectId
    ? createProjectCollaborationEntityKey(
        context.execution.workspaceId,
        detail.issue.assignedProjectId,
      )
    : undefined
  await dependencies.collaboration.createComment({
    workspaceId: context.execution.workspaceId,
    teamId: target.teamId,
    issueId: target.workItemId,
    workItemTitle: detail.issue.title,
    entityKey,
    projectId: detail.issue.assignedProjectId,
    projectEntityKey,
    assigneeMemberKey: detail.issue.assigneeUserId,
    actorMemberKey: `automation:${context.execution.ruleId}`,
    bodyMarkdown: body,
    commentId,
    automaticWatcherCandidates: createTeamIssueAutomaticWatcherCandidates(detail.issue),
    deepLink: createTeamIssueDeepLink(target.teamId, target.workItemId),
    authorizationConditionChecks,
    auditContext,
  })
}

/**
 * Lists the members a notify action reaches: its listed keys, plus the assignee of the Work Item
 * the rule runs for when the action asks for it and the Work Item has one.
 *
 * @param action - Validated notify action.
 * @param context - Durable Automation execution context.
 * @returns Distinct recipient member keys.
 */
function readAutomationNotificationRecipients(
  action: Extract<AutomationAction, { type: 'notify' }>,
  context: AutomationActionExecutionContext,
): string[] {
  const assignee = action.notifyAssignee === true
    ? context.event.workItem?.assigneeUserId
    : undefined
  return [...new Set([
    ...action.recipientMemberKeys,
    ...(typeof assignee === 'string' && assignee.trim() ? [assignee.trim()] : []),
  ])]
}

/**
 * Appends an Automation notification or approval event to the audit outbox.
 *
 * @param eventType - Stable audit event type.
 * @param summary - Safe event summary.
 * @param recipientMemberKeys - Notification recipient member keys.
 * @param context - Durable Automation execution context.
 * @param metadata - Redacted action metadata.
 * @param dependencies - Ports used to append the event.
 * @returns A promise that resolves after the event is appended.
 */
async function emitAutomationOutboxEvent(
  eventType: string,
  summary: string,
  recipientMemberKeys: string[],
  context: AutomationActionExecutionContext,
  metadata: Record<string, AutomationValue>,
  dependencies: AutomationActionExecutorDependencies,
) {
  const tableName = getConfiguredAuditTableName()
  if (!tableName) {
    throw new AutomationError('unavailable', 'AutomationAuditUnavailable', 'Audit outbox is not configured.', true)
  }
  const target = readOptionalAutomationWorkItemTarget(context.event)
  const event = createAuditEvent({
    context: createAutomationMutationContext(context, metadata),
    eventType,
    entity: {
      type: target ? 'work-item' : 'automation-execution',
      id: target ? `${target.teamId}#${target.workItemId}` : context.execution.id,
    },
    summary,
    expiresAt: calculateAuditExpiresAt(
      new Date().toISOString(),
      getConfiguredAuditRetentionDays(),
    ),
    metadata: {
      ...metadata,
      ...(target ? { teamId: target.teamId, issueId: target.workItemId } : {}),
      automationRuleLineage: createAutomationRuleLineage(context),
      notificationTitle: summary,
      notificationCandidates: recipientMemberKeys.map((memberKey) => ({
        memberKey,
        reason: eventType === 'approval.requested' ? 'approval' : 'automation',
      })),
    },
  })
  const auditEvents = dependencies.auditEvents
  if (!auditEvents.putEvent) {
    throw new AutomationError(
      'unavailable',
      'AutomationAuditUnavailable',
      'Audit outbox does not provide an immutable writer.',
      true,
    )
  }
  try {
    await auditEvents.putEvent(event)
  } catch {
    throw new AutomationError(
      'unavailable',
      'AutomationAuditUnavailable',
      'Audit outbox write failed.',
      true,
    )
  }
}

function createAutomationMutationContext(
  context: AutomationActionExecutionContext,
  body: unknown,
) {
  return createMutationAuditContext({
    workspaceId: context.execution.workspaceId,
    actor: {
      id: `automation:${context.execution.ruleId}`,
      kind: 'service',
      displayName: 'mukuroji automation',
    },
    idempotencyKey: context.idempotencyKey,
    correlationId: context.execution.id,
    request: {
      method: 'AUTOMATION',
      path: `/automation/executions/${context.execution.id}/actions/${context.actionIndex}`,
      body,
    },
    source: {
      kind: 'system',
      requestId: context.execution.id,
      route: `automation-lineage:${createAutomationRuleLineage(context).join(',')}`,
    },
  })
}

function createAutomationRuleLineage(context: AutomationActionExecutionContext) {
  return [...(context.event.automationRuleLineage ?? []), context.execution.ruleId]
}

/** Bucket length of rate-limit notifications, so a busy rule reports at most once an hour. */
const AUTOMATION_RATE_LIMIT_NOTIFICATION_BUCKET_MS = 60 * 60_000

/** Settings page that lists Automation execution history. */
const AUTOMATION_EXECUTION_HISTORY_PATH = '/settings?automationTab=runs#settings-automation'

/** Sunday-based weekday number of each work calendar weekday. */
const WORK_CALENDAR_WEEKDAY_NUMBERS: Record<WorkItemScheduleWeekday, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
}

/**
 * Creates the source a business-day Recurring Work reads its Team's effective work calendar from.
 *
 * @param dependencies - Work calendar reads.
 * @returns The work calendar source.
 */
export function createAutomationWorkCalendarSource(
  dependencies: Pick<AutomationActionExecutorDependencies, 'workCalendarSources'> =
    ambientAutomationActionExecutorDependencies,
): AutomationWorkCalendarSource {
  return {
    async readTeamWorkCalendar(workspaceId, teamId) {
      const policy = await readWorkspaceWorkItemCalendarPolicy(
        workspaceId,
        { teamId },
        dependencies.workCalendarSources,
      )
      return {
        workingWeekdays: new Set(policy.workingWeekdays.map((weekday) =>
          WORK_CALENDAR_WEEKDAY_NUMBERS[weekday])),
        holidays: new Set(policy.holidays),
      }
    },
  }
}

/**
 * Creates the reporter that tells a rule's creator and the Workspace administrators that the
 * rule dead-lettered or hit its rate limit, through their Inbox.
 *
 * The notification is an audit event with a deterministic ID: one per dead-lettered attempt, and
 * one per rule and hour for rate-limit skips, so a redelivered outcome does not notify twice.
 *
 * @param dependencies - Ports for the member list and the audit outbox.
 * @returns The failure notifier.
 */
export function createAutomationExecutionFailureNotifier(
  dependencies: Pick<AutomationActionExecutorDependencies, 'auditEvents' | 'workspaceAccess'> =
    ambientAutomationActionExecutorDependencies,
): AutomationExecutionFailureNotifier {
  return {
    async notify(rule, execution, kind) {
      const recipients = await listAutomationFailureRecipients(rule, dependencies)
      if (recipients.length === 0) return
      const auditEvents = dependencies.auditEvents
      if (!getConfiguredAuditTableName() || !auditEvents.putEvent) {
        throw new AutomationError('unavailable', 'AutomationAuditUnavailable', 'Audit outbox is not configured.', true)
      }
      await auditEvents.putEvent(createAutomationFailureAuditEvent(rule, execution, kind, recipients))
    },
  }
}

/**
 * Lists who hears about a rule failure: its creator while still an active member, then the
 * active owners and administrators, up to the administrator limit.
 *
 * @param rule - Failed rule.
 * @param dependencies - Member list port.
 * @returns Unique recipient member keys.
 */
async function listAutomationFailureRecipients(
  rule: AutomationRule,
  dependencies: Pick<AutomationActionExecutorDependencies, 'workspaceAccess'>,
) {
  const members = await dependencies.workspaceAccess.listActiveMembers(rule.workspaceId)
  const active = members.filter((member) => member.status === 'active')
  const recipients = new Set<string>()
  if (rule.createdByMemberKey && active.some((member) => member.memberKey === rule.createdByMemberKey)) {
    recipients.add(rule.createdByMemberKey)
  }
  const administrators = active
    .filter((member) => member.role === 'owner' || member.role === 'admin')
    .map((member) => member.memberKey)
    .sort()
    .slice(0, AUTOMATION_FAILURE_NOTIFICATION_ADMIN_LIMIT)
  for (const memberKey of administrators) recipients.add(memberKey)
  return [...recipients]
}

/**
 * Builds the Workspace-scoped audit event that carries one rule failure notification.
 *
 * @param rule - Failed rule version.
 * @param execution - Saved failed execution.
 * @param kind - Which failure happened.
 * @param recipients - Members to notify.
 * @returns The immutable audit event.
 */
function createAutomationFailureAuditEvent(
  rule: AutomationRule,
  execution: AutomationExecution,
  kind: AutomationExecutionFailureKind,
  recipients: string[],
): AuditEventV1 {
  const deadLetter = kind === 'dead-letter'
  const occurredAt = execution.completedAt ?? new Date().toISOString()
  const bucket = Math.floor(Date.parse(occurredAt) / AUTOMATION_RATE_LIMIT_NOTIFICATION_BUCKET_MS)
  const idempotencyKey = deadLetter
    ? `automation-dead-letter:${execution.id}:${execution.attempts}`
    : `automation-rate-limited:${rule.id}:${bucket}`
  const eventType = deadLetter
    ? AUTOMATION_EXECUTION_DEAD_LETTERED_EVENT_TYPE
    : AUTOMATION_RULE_RATE_LIMITED_EVENT_TYPE
  const summary = deadLetter
    ? `Automation rule "${rule.name}" failed and stopped retrying.`
    : `Automation rule "${rule.name}" was skipped because it reached its rate limit.`
  const requestBody = deadLetter
    ? { executionId: execution.id, attempts: execution.attempts }
    : { ruleId: rule.id, bucket }
  return createAuditEvent({
    context: createMutationAuditContext({
      workspaceId: rule.workspaceId,
      actor: { id: `automation:${rule.id}`, kind: 'service', displayName: 'mukuroji automation' },
      idempotencyKey,
      correlationId: execution.id,
      occurredAt,
      request: {
        method: 'AUTOMATION',
        path: `/automation/rules/${rule.id}/failures`,
        body: requestBody,
      },
      source: { kind: 'system', requestId: execution.id, route: 'automation-failure-notification' },
    }),
    eventType,
    entity: { type: 'automation-rule', id: rule.id },
    summary,
    expiresAt: calculateAuditExpiresAt(occurredAt, getConfiguredAuditRetentionDays()),
    metadata: {
      ruleId: rule.id,
      ruleVersion: rule.version,
      executionId: execution.id,
      ...(execution.errorCode ? { errorCode: execution.errorCode } : {}),
      deepLink: AUTOMATION_EXECUTION_HISTORY_PATH,
      notificationTitle: rule.name,
      notificationMessage: createNotificationMessage(
        deadLetter ? 'automation.execution-dead-lettered' : 'automation.rule-rate-limited',
        { ruleName: rule.name },
      ),
      notificationCandidates: recipients.map((memberKey) => ({ memberKey, reason: 'automation' })),
    },
  })
}

function readAutomationWorkItemTarget(event: AutomationEvent) {
  const target = readOptionalAutomationWorkItemTarget(event)
  if (!target) {
    throw new AutomationError('invalid-input', 'AutomationTargetMissing', 'Action requires a Work Item target.')
  }
  return target
}

function readOptionalAutomationWorkItemTarget(event: AutomationEvent) {
  const teamId = readAutomationMetadataText(event, 'teamId') ?? readAutomationText(event.workItem?.teamId)
  const workItemId = readAutomationMetadataText(event, 'issueId') ??
    readAutomationMetadataText(event, 'workItemId') ??
    readAutomationText(event.workItem?.id)
  return teamId && workItemId ? { teamId, workItemId } : undefined
}

function isAutomationPatchApplied(
  issue: TeamIssueResponseItem,
  patch: Record<string, AutomationValue>,
) {
  const current: unknown = issue
  if (!isRecord(current)) return false
  return Object.entries(patch)
    .filter(([field]) => field !== 'typeChangeResolution')
    .every(([field, expected]) => automationValuesEqual(current[field] ?? null, expected))
}

function automationValuesEqual(first: unknown, second: unknown): boolean {
  if (Object.is(first, second)) return true
  if (Array.isArray(first) && Array.isArray(second)) {
    return first.length === second.length &&
      first.every((value, index) => automationValuesEqual(value, second[index]))
  }
  if (isRecord(first) && isRecord(second)) {
    const firstKeys = Object.keys(first).sort()
    const secondKeys = Object.keys(second).sort()
    return firstKeys.length === secondKeys.length &&
      firstKeys.every((key, index) =>
        key === secondKeys[index] && automationValuesEqual(first[key], second[key])
      )
  }
  return false
}

/**
 * Requires the Team a Triage-purpose endpoint routes to to be active in the Workspace.
 *
 * @param workspaceId - Workspace that owns the endpoint.
 * @param teamId - Routing Team.
 * @returns Condition checks that keep the Team active until the endpoint reservation commits.
 */
async function createTriageRoutingTeamFences(workspaceId: string, teamId: string) {
  // Triage rejects Team IDs outside its identifier grammar, so such a Team could never
  // receive a delivered entry; refuse the endpoint instead of accepting dead deliveries.
  if (!isTriageTeamIdentifier(teamId)) {
    throw new AutomationError(
      'invalid-input',
      'AutomationInboundWebhookTriageTeamUnsupported',
      'Triage cannot route entries to this Team ID.',
    )
  }
  const projectDirectory = workspaceDependencies.projectDirectory
  if (!projectDirectory.createActiveReferenceConditionChecks) {
    throw new AutomationError(
      'unavailable',
      'AutomationInboundWebhookTriageTeamUnavailable',
      'Triage routing Team fencing is unavailable.',
      true,
    )
  }
  try {
    return await projectDirectory.createActiveReferenceConditionChecks(workspaceId, teamId)
  } catch (error) {
    if (error instanceof ProjectDataError && error.code === 'TeamNotFound') {
      throw new AutomationError(
        'invalid-input',
        'AutomationInboundWebhookTriageTeamNotFound',
        'The Triage routing Team does not exist.',
      )
    }
    throw error
  }
}

/** Verified delivery facts shared by every inbound webhook purpose. */
type VerifiedInboundWebhookDelivery = {
  /** Sender idempotency key. */
  idempotencyKey: string
  /** SHA-256 of the raw body. */
  bodyFingerprint: string
  /** Fingerprint of the verified signature. */
  signatureFingerprint: string
  /** Verified signature timestamp. */
  signatureTimestamp: string
}

/**
 * Turns a verified Triage-purpose delivery into a Triage entry.
 *
 * The delivery is recorded with the same replay and signature receipts as Automation
 * deliveries, but under a `triage.webhook-received` audit event that carries no payload
 * and is never matched by Automation rules. The entry is idempotent by endpoint and
 * event ID, so a redelivery after a lost response returns the same entry.
 *
 * @param c - Hono request context.
 * @param endpoint - Verified active endpoint.
 * @param payload - Parsed JSON body.
 * @param delivery - Verified delivery facts.
 * @returns 202 with the delivery event ID and the Triage entry ID.
 */
async function deliverTriageWebhook(
  c: Context,
  endpoint: AutomationInboundWebhookEndpointRecord,
  payload: unknown,
  delivery: VerifiedInboundWebhookDelivery,
) {
  try {
    const teamId = endpoint.triageRouting?.teamId
    if (!teamId) throw automationInboundWebhookUnavailable()
    const envelope = readWebhookTriageEnvelope(payload)
    const auditTableName = getConfiguredAuditTableName()
    if (!auditTableName) throw automationInboundWebhookUnavailable()
    const path = `/api/automation/inbound-webhooks/${endpoint.opaqueEndpointId}`
    const auditContext = createMutationAuditContext({
      workspaceId: endpoint.workspaceId,
      actor: { id: `inbound-webhook:${endpoint.id}`, kind: 'service', displayName: endpoint.name },
      idempotencyKey: createHash('sha256').update(`${endpoint.id}\0${delivery.idempotencyKey}`).digest('hex'),
      request: { method: 'POST', path, body: { endpointId: endpoint.id, bodyFingerprint: delivery.bodyFingerprint } },
      source: {
        kind: 'api',
        requestId: c.req.header('X-Request-Id'),
        method: 'POST',
        route: path,
        ipAddress: resolveTrustedClientAddress(c),
        userAgent: c.req.header('User-Agent'),
      },
    })
    const event = createAuditEvent({
      context: auditContext,
      eventType: 'triage.webhook-received',
      entity: { type: 'automation-webhook', id: endpoint.id },
      summary: 'A Triage webhook was received.',
      metadata: { webhookId: endpoint.id, teamId },
      expiresAt: calculateAuditExpiresAt(auditContext.occurredAt, getConfiguredAuditRetentionDays()),
    })
    const recorded = await automationDependencies.inboundWebhooks.recordInboundWebhookDelivery(endpoint, {
      ...delivery,
      eventId: event.eventId,
      auditMutation: createAuditEventTransactPut(auditTableName, event),
    })
    return await admitTriageWebhookEntry(c, endpoint, teamId, envelope, delivery.idempotencyKey, recorded)
  } catch (error) {
    if (error instanceof TriageError) return toTriageErrorResponse(c, error)
    throw error
  }
}

/**
 * Creates, or replays, the Triage entry of a delivery whose receipt has committed.
 *
 * @param c - Hono request context.
 * @param endpoint - Endpoint that accepted the delivery.
 * @param teamId - Routing Team of the endpoint.
 * @param envelope - Validated webhook envelope.
 * @param idempotencyKey - Sender idempotency key.
 * @param recorded - Committed receipt's event ID and first accepted time.
 * @returns 202 with the delivery event ID and the Triage entry ID, or a Triage error response.
 */
async function admitTriageWebhookEntry(
  c: Context,
  endpoint: AutomationInboundWebhookEndpointRecord,
  teamId: string,
  envelope: CreateWebhookTriageEntryInput,
  idempotencyKey: string,
  recorded: { eventId: string; acceptedAt?: string },
) {
  let receipt
  try {
    receipt = await workItemDependencies.triage.createWebhookEntry(
      endpoint.workspaceId,
      teamId,
      { id: endpoint.id, name: endpoint.name },
      envelope,
      {
        // Delivery keys may be up to 256 characters; the Triage receipt stores a fixed-length digest.
        key: createHash('sha256').update(`${endpoint.id}\0${idempotencyKey}`).digest('hex'),
        fingerprint: createTriageInputFingerprint(envelope),
      },
      // A retry after a failed admission keeps the time the delivery was first accepted.
      // The admission validator checks the routing Team with a commit-time condition.
      recorded.acceptedAt ? { receivedAt: recorded.acceptedAt } : {},
    )
  } catch (error) {
    // Admission failures, including infrastructure errors, use the Triage error envelope.
    return toTriageErrorResponse(c, error)
  }
  const response: AutomationInboundWebhookDeliveryResponse = { eventId: recorded.eventId, triageEntryId: receipt.entry.id }
  return c.json(response, 202)
}

/**
 * Finishes a Triage delivery whose receipt already committed, whatever the endpoint's state.
 *
 * A committed receipt is the server's acceptance of that delivery, so a retry completes its
 * Triage entry even after the endpoint's secret is rotated, or the endpoint is paused or
 * revoked and its secret deleted. The retry must carry the same idempotency key and the exact
 * raw body the receipt accepted; the body was authenticated when the receipt committed, and a
 * SHA-256 match binds the retry to it. Any other request, including every new delivery, gets
 * no recovery and goes through current-secret verification.
 *
 * @param c - Hono request context.
 * @param opaqueEndpointId - Public endpoint identifier from the request path.
 * @returns The admission response when an accepted delivery matches; otherwise the raw body,
 *   when this check had to read it, for normal verification.
 */
async function completeAcceptedTriageWebhookDelivery(
  c: Context,
  opaqueEndpointId: string,
): Promise<{ completed?: Response; rawBody?: Uint8Array }> {
  const idempotencyKey = c.req.header('Idempotency-Key')?.trim()
  if (!idempotencyKey || idempotencyKey.length > 256) return {}
  const accepted = await automationDependencies.inboundWebhooks.resolveAcceptedTriageWebhookDelivery(
    opaqueEndpointId,
    idempotencyKey,
  )
  const teamId = accepted?.endpoint.triageRouting?.teamId
  if (!accepted || !teamId) return {}
  const rawBody = await readAutomationInboundWebhookBody(c.req.raw)
  if (createHash('sha256').update(rawBody).digest('hex') !== accepted.bodyFingerprint) return { rawBody }
  try {
    const envelope = readWebhookTriageEnvelope(parseAutomationInboundWebhookJson(rawBody))
    await enforceActiveTenantForWorkspace(accepted.endpoint.workspaceId)
    return {
      completed: await admitTriageWebhookEntry(c, accepted.endpoint, teamId, envelope, idempotencyKey, accepted),
    }
  } catch (error) {
    if (error instanceof TriageError) return { completed: toTriageErrorResponse(c, error) }
    throw error
  }
}

/**
 * Reads a required identifier of a dry run request.
 *
 * @param value - Untrusted body field.
 * @param label - Field name used in the error.
 * @returns The trimmed identifier.
 */
function requireAutomationDryRunText(value: unknown, label: string) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > 256) {
    throw new AutomationError(
      'invalid-input',
      'InvalidAutomationDryRunInput',
      `Dry run ${label} must be a non-empty string of at most 256 characters.`,
    )
  }
  return text
}

/**
 * Narrows a Work Item snapshot to the Automation values conditions read.
 *
 * @param value - Cloned Work Item.
 * @returns Whether every field is an Automation value.
 */
function isAutomationValueRecord(value: unknown): value is Record<string, AutomationValue> {
  return isRecord(value) && isAutomationValue(value)
}

function toAutomationErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) {
    return toCognitoDirectoryErrorResponse(c, error)
  }
  if (error instanceof WorkspaceAccessError || error instanceof ProjectDataError) {
    return toProjectDataErrorResponse(c, error)
  }
  if (error instanceof WorkItemConfigurationError) {
    return toWorkItemConfigurationErrorResponse(c, error)
  }
  if (error instanceof FileProofingError) {
    return toFileProofingErrorResponse(c, error)
  }
  if (!(error instanceof AutomationError)) {
    console.error(error)
    return c.json({ message: 'Automation data is unavailable.' }, 502)
  }
  const status = mapAutomationErrorStatus(error.category)
  if (status >= 500) console.error(error)
  return c.json({ code: error.code, message: error.message }, status)
}

/**
 * Registers the automation HTTP routes on the shared route application.
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerAutomationRoutes(routeApp: Hono): void {
  /** 呼び出し元が管理できる Automation 定義の範囲（Workspace と Team）を返します。 */
  routeApp.get('/api/automation/management-scopes', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      return c.json(await listDelegatedManagementScopes(principal, 'automation.manage'))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace の versioned automation rules を返します。 */
  routeApp.get('/api/automation/rules', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      return c.json({ rules: await automationDependencies.ruleTemplates.listRules(principal.directoryId) })
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が automation rule を作成します。 */
  routeApp.post('/api/automation/rules', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const input = validateCreateAutomationRuleInput(await readAutomationJson(c))
      await requireDelegatedManagement(principal, input.ownerTeamId)
      const ownerTeamId = input.ownerTeamId
      return c.json(await automationDependencies.ruleTemplates.createRule(
        principal.directoryId,
        input,
        c.req.header('Idempotency-Key')?.trim() || undefined,
        principal.workspaceMember.memberKey,
        ownerTeamId === undefined
          ? undefined
          : (actions) => assertAutomationActionsUseOwnerTeamProjects(principal.directoryId, ownerTeamId, actions),
      ), 201)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /**
   * Workspace 管理者（Team rule は所有 Team の Team manager も）が保存前の rule を一つの Work Item に当てはめ、一致するかと各 action の予定を
   * 返します。Action は実行しません。
   */
  routeApp.post('/api/automation/rule-dry-runs', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      await requireSomeDelegatedManagement(principal, 'automation.manage')
      const body = await readAutomationJson(c)
      const rule = validateCreateAutomationRuleInput(body.rule)
      await requireDelegatedManagement(principal, rule.ownerTeamId)
      const teamId = requireAutomationDryRunText(body.teamId, 'Team ID')
      const workItemId = requireAutomationDryRunText(body.workItemId, 'Work Item ID')
      if (rule.ownerTeamId !== undefined && teamId !== rule.ownerTeamId) {
        throw teamScopeViolation('A Team rule can only be tried on Work Items of its own Team.')
      }
      await requireAutomationTeam(principal.directoryId, teamId)
      // Workspace administration does not grant every Project, so the dry run reads the Work Item
      // only when the administrator could view it; otherwise its values would leak through the plan.
      const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
      // A JSON round trip drops unset fields, as the stored event snapshot does.
      const workItem: unknown = JSON.parse(JSON.stringify(detail.issue))
      if (!isAutomationValueRecord(workItem)) {
        throw new AutomationError(
          'unavailable',
          'AutomationDryRunWorkItemUnavailable',
          'The Work Item cannot be read as Automation values.',
        )
      }
      return c.json(dryRunAutomationRule(rule, principal.directoryId, workItem))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /**
   * Workspace 管理者（Team rule は所有 Team の Team manager も）が automation rule を削除します。実行中や再試行待ちの execution は、保存済み
   * の rule version を使って最後まで動きます。
   */
  routeApp.delete('/api/automation/rules/:ruleId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      await requireSomeDelegatedManagement(principal, 'automation.manage')
      const input = validateDeleteAutomationDefinitionInput(await readAutomationJson(c))
      const ruleId = c.req.param('ruleId')
      const current = await automationDependencies.ruleTemplates.getRule(principal.directoryId, ruleId)
      if (!current) {
        throw new AutomationError('not-found', 'AutomationRuleNotFound', 'Automation rule was not found.')
      }
      await requireDelegatedManagement(principal, current.ownerTeamId, { existingDefinition: true })
      await automationDependencies.ruleTemplates.deleteRule(
        principal.directoryId,
        ruleId,
        input.expectedRevision,
      )
      return c.body(null, 204)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が automation rule の新 version を保存します。 */
  routeApp.patch('/api/automation/rules/:ruleId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const input = await readAutomationJson(c) as UpdateAutomationRuleInput
      const current = await automationDependencies.ruleTemplates.getRule(
        principal.directoryId,
        c.req.param('ruleId'),
      )
      if (!current) {
        throw new AutomationError('not-found', 'AutomationRuleNotFound', 'Automation rule was not found.')
      }
      await requireDelegatedManagement(principal, current.ownerTeamId, { existingDefinition: true })
      const ownerTeamId = current.ownerTeamId
      return c.json(await automationDependencies.ruleTemplates.updateRule(
        principal.directoryId,
        c.req.param('ruleId'),
        input,
        ownerTeamId === undefined
          ? undefined
          : (actions) => assertAutomationActionsUseOwnerTeamProjects(principal.directoryId, ownerTeamId, actions),
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者へ secret を除いた inbound webhook endpoints を返します。 */
  routeApp.get('/api/automation/inbound-webhooks', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      return c.json({
        endpoints: await automationDependencies.inboundWebhooks.listInboundWebhookEndpoints(principal.directoryId),
      })
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が server-issued inbound webhook endpoint を作成します。 */
  routeApp.post('/api/automation/inbound-webhooks', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      const idempotencyKey = readRequiredInboundWebhookIdempotencyKey(c)
      const input = validateCreateAutomationInboundWebhookEndpointInput(await readAutomationJson(c))
      const triageRouting = input.triageRouting
      // A replay returns the endpoint created by the original request, even if the Team changed since.
      const provisioning = await automationDependencies.inboundWebhooks.reserveCreateInboundWebhookEndpoint(
        principal.directoryId,
        principal.actorId,
        input,
        idempotencyKey,
        getAutomationInboundWebhookBaseUrl(c),
        triageRouting
          ? () => createTriageRoutingTeamFences(principal.directoryId, triageRouting.teamId)
          : undefined,
      )
      const { completed, signingSecret } = await provisionAutomationInboundWebhookEndpoint(
        provisioning,
      )
      return c.json({
        endpoint: toAutomationInboundWebhookEndpoint(completed),
        signingSecret,
      }, 201)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者へ secret を除いた inbound webhook endpoint を返します。 */
  routeApp.get('/api/automation/inbound-webhooks/:endpointId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      return c.json(await requireAutomationInboundWebhookEndpoint(
        principal.directoryId,
        c.req.param('endpointId'),
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が inbound webhook endpoint の表示名を更新します。 */
  routeApp.patch('/api/automation/inbound-webhooks/:endpointId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      return c.json(await automationDependencies.inboundWebhooks.updateInboundWebhookEndpoint(
        principal.directoryId,
        c.req.param('endpointId'),
        validateUpdateAutomationInboundWebhookEndpointInput(await readAutomationJson(c)),
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が inbound webhook endpoint を pause します。 */
  routeApp.post('/api/automation/inbound-webhooks/:endpointId/pause', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      return c.json(await automationDependencies.inboundWebhooks.setInboundWebhookEndpointStatus(
        principal.directoryId,
        c.req.param('endpointId'),
        validateAutomationInboundWebhookLifecycleInput(await readAutomationJson(c)),
        'paused',
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が inbound webhook endpoint を resume します。 */
  routeApp.post('/api/automation/inbound-webhooks/:endpointId/resume', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      return c.json(await automationDependencies.inboundWebhooks.setInboundWebhookEndpointStatus(
        principal.directoryId,
        c.req.param('endpointId'),
        validateAutomationInboundWebhookLifecycleInput(await readAutomationJson(c)),
        'active',
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が signing secret generation を rotate します。 */
  routeApp.post('/api/automation/inbound-webhooks/:endpointId/rotate', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      const idempotencyKey = readRequiredInboundWebhookIdempotencyKey(c)
      const provisioning = await automationDependencies.inboundWebhooks.reserveRotateInboundWebhookEndpoint(
        principal.directoryId,
        principal.actorId,
        c.req.param('endpointId'),
        validateAutomationInboundWebhookLifecycleInput(await readAutomationJson(c)),
        idempotencyKey,
      )
      const { completed, signingSecret } = await provisionAutomationInboundWebhookEndpoint(
        provisioning,
      )
      return c.json({
        endpoint: toAutomationInboundWebhookEndpoint(completed),
        signingSecret,
      })
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が inbound webhook endpoint と全 secret generations を revoke します。 */
  routeApp.delete('/api/automation/inbound-webhooks/:endpointId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      const revoked = await automationDependencies.inboundWebhooks.revokeInboundWebhookEndpoint(
        principal.directoryId,
        c.req.param('endpointId'),
        validateAutomationInboundWebhookLifecycleInput(await readAutomationJson(c)),
      )
      await automationDependencies.automationInboundWebhookSecrets.delete(
        toAutomationInboundWebhookSecretReference(revoked),
      )
      return c.json(toAutomationInboundWebhookEndpoint(revoked))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** External sender の raw JSON delivery を HMAC 検証して durable outbox event に変換します。 */
  routeApp.post('/api/automation/inbound-webhooks/:opaqueEndpointId', async (c) => {
    try {
      const opaqueEndpointId = c.req.param('opaqueEndpointId')
      const endpoint = await automationDependencies.inboundWebhooks.resolveInboundWebhookEndpoint(
        opaqueEndpointId,
      )
      // A delivery whose receipt already committed finishes before current-secret verification,
      // so a later rotation, pause, or revocation cannot strand it. Every other request,
      // including any new delivery, is verified or rejected below. Only Triage receipts leave a
      // recovery marker, and revocation deletes the public lookup, so the marker read runs only
      // for a Triage endpoint or an ID that no longer resolves.
      const recovery = !endpoint || endpoint.purpose === 'triage'
        ? await completeAcceptedTriageWebhookDelivery(c, opaqueEndpointId)
        : {}
      if (recovery.completed) return recovery.completed
      if (!endpoint || endpoint.status === 'provisioning' || endpoint.status === 'revoked') {
        throw automationInboundWebhookNotFound()
      }
      if (endpoint.status === 'paused') {
        throw new AutomationError(
          'locked',
          'AutomationInboundWebhookPaused',
          'Inbound webhook endpoint is paused.',
        )
      }
      if (!isAutomationInboundWebhookJsonContentType(c.req.header('Content-Type'))) {
        throw new AutomationError(
          'unsupported-media-type',
          'AutomationInboundWebhookContentTypeUnsupported',
          'Content-Type must be application/json with optional UTF-8 charset.',
        )
      }

      const idempotencyKey = readRequiredInboundWebhookIdempotencyKey(c)
      const rawBody = recovery.rawBody ?? await readAutomationInboundWebhookBody(c.req.raw)
      const signatureTimestamp = readAutomationInboundWebhookTimestamp(
        c.req.header('X-Mukuroji-Timestamp'),
      )
      const secretReference = toAutomationInboundWebhookSecretReference(endpoint)
      const signingSecret = await automationDependencies.automationInboundWebhookSecrets.get(secretReference)
      const signatureFingerprint = verifyAutomationInboundWebhookSignature(
        signingSecret,
        signatureTimestamp,
        rawBody,
        c.req.header('X-Mukuroji-Signature'),
      )
      const payload = parseAutomationInboundWebhookJson(rawBody)
      if (!isAutomationValue(payload)) {
        throw new AutomationError(
          'invalid-input',
          'AutomationInboundWebhookJsonInvalid',
          'Request body contains an unsupported JSON value.',
        )
      }
      const bodyFingerprint = createHash('sha256').update(rawBody).digest('hex')
      await enforceActiveTenantForWorkspace(endpoint.workspaceId)
      if (endpoint.purpose === 'triage') {
        return await deliverTriageWebhook(c, endpoint, payload, { idempotencyKey, bodyFingerprint, signatureFingerprint, signatureTimestamp })
      }

      const auditTableName = getConfiguredAuditTableName()
      if (!auditTableName) throw automationInboundWebhookUnavailable()
      const path = `/api/automation/inbound-webhooks/${endpoint.opaqueEndpointId}`
      const auditContext = createMutationAuditContext({
        workspaceId: endpoint.workspaceId,
        actor: {
          id: `inbound-webhook:${endpoint.id}`,
          kind: 'service',
          displayName: endpoint.name,
        },
        idempotencyKey: createHash('sha256')
          .update(`${endpoint.id}\0${idempotencyKey}`)
          .digest('hex'),
        request: {
          method: 'POST',
          path,
          body: { endpointId: endpoint.id, bodyFingerprint },
        },
        source: {
          kind: 'api',
          requestId: c.req.header('X-Request-Id'),
          method: 'POST',
          route: path,
          ipAddress: resolveTrustedClientAddress(c),
          userAgent: c.req.header('User-Agent'),
        },
      })
      const event = createAuditEvent({
        context: auditContext,
        eventType: 'webhook.received',
        entity: { type: 'automation-webhook', id: endpoint.id },
        summary: 'Automation webhook was received.',
        metadata: { webhookId: endpoint.id, payload },
        expiresAt: calculateAuditExpiresAt(
          auditContext.occurredAt,
          getConfiguredAuditRetentionDays(),
        ),
      })
      const delivery = await automationDependencies.inboundWebhooks.recordInboundWebhookDelivery(endpoint, {
        idempotencyKey,
        bodyFingerprint,
        signatureFingerprint,
        signatureTimestamp,
        eventId: event.eventId,
        auditMutation: createAuditEventTransactPut(auditTableName, event),
      })
      return c.json({ eventId: delivery.eventId }, 202)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace の versioned automation templates を返します。 */
  routeApp.get('/api/automation/templates', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      return c.json({ templates: await automationDependencies.ruleTemplates.listTemplates(principal.directoryId) })
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が automation template を作成します。 */
  routeApp.post('/api/automation/templates', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const input = validateCreateAutomationTemplateInput(await readAutomationJson(c))
      await requireDelegatedManagement(principal, input.ownerTeamId)
      return c.json(await automationDependencies.ruleTemplates.createTemplate(
        principal.directoryId,
        input,
        c.req.header('Idempotency-Key')?.trim() || undefined,
      ), 201)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が automation template の新 version を保存します。 */
  routeApp.patch('/api/automation/templates/:templateId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const input = await readAutomationJson(c) as UpdateAutomationTemplateInput
      const current = await automationDependencies.ruleTemplates.getTemplate(
        principal.directoryId,
        c.req.param('templateId'),
      )
      if (!current) {
        throw new AutomationError('not-found', 'AutomationTemplateNotFound', 'Automation template was not found.')
      }
      await requireDelegatedManagement(principal, current.ownerTeamId, { existingDefinition: true })
      return c.json(await automationDependencies.ruleTemplates.updateTemplate(
        principal.directoryId,
        c.req.param('templateId'),
        input,
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が template の current version を複製します。 */
  routeApp.post('/api/automation/templates/:templateId/duplicate', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const source = await automationDependencies.ruleTemplates.getTemplate(
        principal.directoryId,
        c.req.param('templateId'),
      )
      if (!source) {
        throw new AutomationError('not-found', 'AutomationTemplateNotFound', 'Automation template was not found.')
      }
      // The copy keeps the source's owner, so only someone who manages that scope can copy it.
      await requireDelegatedManagement(principal, source.ownerTeamId)
      return c.json(await automationDependencies.ruleTemplates.createTemplate(
        principal.directoryId,
        validateCreateAutomationTemplateInput({
          ...(source.ownerTeamId === undefined ? {} : { ownerTeamId: source.ownerTeamId }),
          kind: source.kind,
          name: `${source.name} copy`,
          enabled: source.enabled,
          payload: structuredClone(source.payload),
        }),
        c.req.header('Idempotency-Key')?.trim() || undefined,
      ), 201)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が Project/Workflow template を immutable version pin 付きで適用します。 */
  routeApp.post('/api/automation/templates/:templateId/applications', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      const idempotencyKey = c.req.header('Idempotency-Key')?.trim()
      if (!idempotencyKey) {
        throw new AutomationError(
          'invalid-input',
          'AutomationIdempotencyKeyRequired',
          'Idempotency-Key is required for template application.',
        )
      }
      const input = validateApplyAutomationTemplateInput(await readAutomationJson(c))
      if (
        input.target.kind === 'workflow' &&
        input.target.scopeType === 'workspace' &&
        input.target.scopeId !== principal.directoryId
      ) {
        throw new AutomationError(
          'invalid-input',
          'InvalidAutomationInput',
          'Workspace workflow target must match the authenticated Workspace.',
        )
      }
      if (input.target.kind === 'workflow' && input.target.scopeType === 'team') {
        await requireTeamConfigurationAdministration(principal, input.target.scopeId)
      }
      // A Project template's WBS keeps the calendar of the first request on every retry; a retry
      // returns its receipt without reading the calendar again. A new receipt must match the
      // preview the caller accepted, so the dates it creates are the dates the caller saw.
      // The WBS counts its working days on the target Team's calendar, which the new Project starts
      // from (ADR 0058).
      const target = input.target
      const application = await automationDependencies.ruleTemplates.reserveTemplateApplication(
        principal.directoryId,
        principal.actorId,
        c.req.param('templateId'),
        target,
        idempotencyKey,
        async (templateVersion) => {
          const calendarPolicy = await readWorkspaceWorkItemCalendarPolicy(
            principal.directoryId,
            target.kind === 'project' ? { teamId: target.teamId } : undefined,
          )
          const expected = input.expectedPreview
          if (
            expected !== undefined && (
              expected.templateVersion !== templateVersion ||
              expected.calendarFingerprint !== createProjectTemplateCalendarFingerprint(calendarPolicy)
            )
          ) {
            throw new AutomationError(
              'conflict',
              'AutomationTemplatePreviewStale',
              'The template or the working calendar changed after the preview. Preview again before applying.',
            )
          }
          return calendarPolicy
        },
      )
      return c.json(await executeAutomationTemplateApplication(c, principal, application))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /**
   * Workspace 管理者が Project template の適用を dry-run し、作成される件数・日付と検証エラーを返します。
   * 何も書き込みません。
   */
  routeApp.post('/api/automation/templates/:templateId/application-previews', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      const input = validateApplyAutomationTemplateInput(await readAutomationJson(c))
      if (input.target.kind !== 'project') {
        throw new AutomationError(
          'invalid-input',
          'InvalidAutomationInput',
          'Only a Project template application can be previewed.',
        )
      }
      const template = await automationDependencies.ruleTemplates.getTemplate(
        principal.directoryId,
        c.req.param('templateId'),
      )
      if (!template || template.kind !== 'project' || !template.enabled) {
        throw new AutomationError(
          'conflict',
          'AutomationTemplateUnavailable',
          'The selected Project or Workflow template is unavailable.',
        )
      }
      assertTemplateTargetWithinOwnerTeam(template, input.target)
      const names = readLocalizedNames(template.payload)
      return c.json(await previewProjectTemplateApplication(
        principal,
        template,
        input.target,
        names.nameJa,
        // The preview counts on the same Team calendar the apply uses (ADR 0058).
        await readWorkspaceWorkItemCalendarPolicy(principal.directoryId, { teamId: input.target.teamId }),
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が durable template application receipt を取得します。 */
  routeApp.get('/api/automation/template-applications/:applicationId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c, true)
      const application = await automationDependencies.ruleTemplates.getTemplateApplication(
        principal.directoryId,
        c.req.param('applicationId'),
      )
      if (!application) {
        throw new AutomationError(
          'not-found',
          'AutomationTemplateApplicationNotFound',
          'Template application was not found.',
        )
      }
      return c.json(application)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /**
   * Workspace 管理者（Team template は所有 Team の Team manager も）が template を削除します。Rule の create action や recurring 定義が使っている
   * template は削除できません。
   */
  routeApp.delete('/api/automation/templates/:templateId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      await requireSomeDelegatedManagement(principal, 'automation.manage')
      const input = validateDeleteAutomationDefinitionInput(await readAutomationJson(c))
      const templateId = c.req.param('templateId')
      const current = await automationDependencies.ruleTemplates.getTemplate(principal.directoryId, templateId)
      if (!current) {
        throw new AutomationError('not-found', 'AutomationTemplateNotFound', 'Automation template was not found.')
      }
      await requireDelegatedManagement(principal, current.ownerTeamId, { existingDefinition: true })
      await deleteUnusedAutomationTemplate(
        automationDependencies,
        principal.directoryId,
        templateId,
        input.expectedRevision,
      )
      return c.body(null, 204)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace の recurring Work 定義を返します。 */
  routeApp.get('/api/recurring-work', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      return c.json({ recurringWorks: await automationDependencies.recurringSchedules.listRecurringWorks(principal.directoryId) })
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が recurring Work 定義を作成します。 */
  routeApp.post('/api/recurring-work', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const input = validateCreateRecurringWorkInput(await readAutomationJson(c))
      await requireDelegatedManagement(principal, input.ownerTeamId)
      await requireAutomationTeam(principal.directoryId, input.teamId)
      return c.json(await automationDependencies.recurringSchedules.createRecurringWork(
        principal.directoryId,
        input,
        c.req.header('Idempotency-Key')?.trim() || undefined,
      ), 201)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が recurring Work 定義の新 version を保存します。 */
  routeApp.patch('/api/recurring-work/:recurringWorkId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const input = await readAutomationJson(c) as UpdateRecurringWorkInput
      const current = await automationDependencies.recurringSchedules.getRecurringWork(
        principal.directoryId,
        c.req.param('recurringWorkId'),
      )
      if (!current) {
        throw new AutomationError('not-found', 'RecurringWorkNotFound', 'Recurring Work definition was not found.')
      }
      await requireDelegatedManagement(principal, current.ownerTeamId, { existingDefinition: true })
      await requireAutomationTeam(principal.directoryId, input.teamId ?? current.teamId)
      return c.json(await automationDependencies.recurringSchedules.updateRecurringWork(
        principal.directoryId,
        c.req.param('recurringWorkId'),
        input,
      ))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /**
   * Workspace 管理者（Team の定義は所有 Team の Team manager も）が recurring Work 定義を削除します。
   * 作成済みの Work Item は残ります。
   */
  routeApp.delete('/api/recurring-work/:recurringWorkId', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      await requireSomeDelegatedManagement(principal, 'automation.manage')
      const input = validateDeleteAutomationDefinitionInput(await readAutomationJson(c))
      const recurringWorkId = c.req.param('recurringWorkId')
      const current = await automationDependencies.recurringSchedules.getRecurringWork(
        principal.directoryId,
        recurringWorkId,
      )
      if (!current) {
        throw new AutomationError('not-found', 'RecurringWorkNotFound', 'Recurring Work definition was not found.')
      }
      await requireDelegatedManagement(principal, current.ownerTeamId, { existingDefinition: true })
      await automationDependencies.recurringSchedules.deleteRecurringWork(
        principal.directoryId,
        recurringWorkId,
        input.expectedRevision,
      )
      return c.body(null, 204)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Automation execution history と partial action state を返します。 */
  routeApp.get('/api/automation/executions', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      return c.json(await automationDependencies.executions.listExecutions({
        workspaceId: principal.directoryId,
        ruleId: c.req.query('ruleId'),
        status: readAutomationExecutionStatus(c.req.query('status')),
        cursor: c.req.query('cursor'),
        limit: readAutomationPageLimit(c.req.query('limit')),
      }))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Workspace 管理者が retryable execution を同じ trigger event で再開します。 */
  routeApp.post('/api/automation/executions/:executionId/retry', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      const executionId = c.req.param('executionId')
      const execution = await automationDependencies.executions.getExecution(principal.directoryId, executionId)
      if (!execution) {
        throw new AutomationError('not-found', 'AutomationExecutionNotFound', 'Automation execution was not found.')
      }
      await requireDelegatedManagement(principal, execution.ownerTeamId, { existingDefinition: true })
      const event = await automationDependencies.executions.getExecutionEvent(principal.directoryId, executionId)
      if (!event) {
        throw new AutomationError('not-found', 'AutomationExecutionNotFound', 'Automation execution was not found.')
      }
      const engine = new AutomationEngine(
        automationDependencies.executions,
        createAutomationActionExecutor(),
        createAutomationExecutionFailureNotifier(),
      )
      return c.json(await engine.retryExecution(principal.directoryId, executionId, event))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Authenticated form submission を durable automation outbox event に変換します。 */
  routeApp.post('/api/automation/forms/:formId/submissions', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      requireWorkspaceBusinessWrite(principal)
      const payload = await readAutomationJson(c)
      const event = await putAutomationIngressEvent(
        c,
        principal,
        c.req.param('formId'),
        { formId: c.req.param('formId'), payload },
      )
      return c.json({ eventId: event.eventId }, 202)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Bulk Work Item mutation を item 単位で検証し、dry-run 結果を返します。 */
  routeApp.post('/api/bulk-operations/preview', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      requireWorkspaceBusinessWrite(principal)
      const request = readWorkspaceBulkOperationRequest(
        await readAutomationJson(c),
        principal.directoryId,
      )
      const preview = await previewBulkOperation(
        request,
        createApiBulkOperationAdapter(principal, c),
      )
      return c.json(toBulkOperationPreviewResponse(preview))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Preview token が一致する Bulk Work Item mutation を確定します。 */
  routeApp.post('/api/bulk-operations', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      requireWorkspaceBusinessWrite(principal)
      const request = readWorkspaceBulkOperationRequest(
        await readAutomationJson(c),
        principal.directoryId,
      )
      const adapter = createApiBulkOperationAdapter(principal, c)
      const preview = await previewBulkOperation(request, adapter)
      const operation = await applyBulkOperation(
        request,
        preview,
        adapter,
        principal.userKey,
        automationDependencies.bulkOperations,
      )
      return c.json(toBulkOperationResponse(operation), 201)
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Bulk operation の retryable failures だけを安全に再実行します。 */
  routeApp.post('/api/bulk-operations/:operationId/retry', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      requireWorkspaceBusinessWrite(principal)
      const operation = await requireBulkOperation(principal.directoryId, c.req.param('operationId'))
      requireBulkOperationOwner(operation, principal.userKey)
      const retried = await retryBulkOperation(
        operation,
        createApiBulkOperationAdapter(principal, c),
        automationDependencies.bulkOperations,
      )
      return c.json(toBulkOperationResponse(retried))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })

  /** Bulk operation の成功 item を current revision guard 付きで undo します。 */
  routeApp.post('/api/bulk-operations/:operationId/undo', async (c) => {
    try {
      const principal = await authenticateAutomationPrincipal(c)
      requireWorkspaceBusinessWrite(principal)
      const operation = await requireBulkOperation(principal.directoryId, c.req.param('operationId'))
      requireBulkOperationOwner(operation, principal.userKey)
      const undone = await undoBulkOperation(
        operation,
        createApiBulkOperationAdapter(principal, c),
        automationDependencies.bulkOperations,
      )
      return c.json(toBulkOperationResponse(undone))
    } catch (error) {
      return toAutomationErrorResponse(c, error)
    }
  })
}
