import { createHash } from 'node:crypto'
import type {
  AiAssistancePolicy,
  ResolvedWorkItemConfiguration,
  TriageActionInput,
  TriageEntry,
  UpdateTriageConfigurationInput,
  WorkItemRelationMutationResponse,
  WorkItemRelationType,
} from '@mukuroji/contracts'
import { createAgentTelemetryAnalyticsSink } from './agent-telemetry-analytics'
import {
  createProductionGitHubIntegrationDependencies,
  createTestGitHubIntegrationDependencies,
} from './github-integration'
import {
  DynamoDbProjectRaidLogStore,
  InMemoryProjectRaidLogStore,
} from '../../modules/project-raid-log'
import {
  DynamoDbProjectDecisionLogStore,
  InMemoryProjectDecisionLogStore,
} from '../../modules/project-decision-log'
import {
  DynamoDbProjectRetrospectiveStore,
  InMemoryProjectRetrospectiveStore,
} from '../../modules/project-retrospective'
import {
  DynamoDbProjectWeeklyReportFormStore,
  InMemoryProjectWeeklyReportFormStore,
} from '../../modules/project-weekly-report-forms'
import {
  DynamoDbProjectExpenseStore,
  InMemoryProjectExpenseStore,
} from '../../modules/project-budget'
import {
  DynamoDbCalendarFeedStore,
  InMemoryCalendarFeedStore,
} from '../../modules/calendar-feeds'
import {
  DynamoDbProjectStatusShareStore,
  InMemoryProjectStatusShareStore,
} from '../../modules/project-status-shares'
import {
  DynamoDbWeeklyReportStore,
  InMemoryWeeklyReportStore,
} from '../../modules/weekly-reports'
import {
  AI_ASSISTANCE_MAX_AVAILABLE_MODELS,
  AI_ASSISTANCE_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_FILE_TYPE_SETTINGS,
  DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
  DEFAULT_WORKSPACE_WORK_PHASE_SETTINGS,
  DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  DEFAULT_WORKSPACE_TIME_ZONE,
  listJapanesePublicHolidays,
  type AiAssistanceAvailableModel,
} from '@mukuroji/contracts'
import { createProductionJapanesePublicHolidayDates } from './japanese-public-holidays'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import {
  createCanonicalPublicAgentRunService,
  createCanonicalPublicWorkItemService,
  requireConfiguredConnectorSyncEngine,
  shouldEnableWorkspaceSearchProjection,
  testEnterpriseIdentityProviderConnection,
} from '../../api/api-router'
import type {
  AiAssistanceDependencies,
  AuditEventsClient,
  AppDependencyOverrides,
  AppDependencies,
  AuthenticationDependencies,
  AutomationDependencies,
  DeveloperPlatformDependencies,
  OperationalDependencies,
  WorkItemDependencies,
  WorkspaceDependencies,
  CapacityPlanningDependencies,
} from './app-dependencies'
import {
  AI_ASSISTANCE_EXTERNAL_PROVIDERS,
  AiAssistanceError,
  createAiAssistanceAvailableModels,
  createAiAssistanceService,
  createAiProviderCredentialService,
  createDisabledAiAssistanceService,
  createAiAssistanceEmfObservability,
  createKmsAiProviderCredentialCipher,
  createLocalAiProviderCredentialCipher,
  DynamoDbAiAssistanceStore,
  findAiAssistanceExternalModel,
  listAiAssistanceExternalModels,
  parseAiAssistanceExternalProviders,
  type AiAssistancePolicyAudit,
  type AiAssistancePolicyAuditInput,
  type AiAssistanceService,
  type AiProviderCredentialAuditInput,
  type AiProviderCredentialCipher,
  type AiProviderCredentialService,
} from '../../modules/ai-assistance'
import type { ProductionAiModelGatewayFactory } from './ai-model-gateway'
import {
  createDynamoDbClient,
  createDynamoDbDocumentClient,
  createPlanningRevisionFenceWriterDynamoDbDocumentClient,
  shouldBootstrapLocalDynamoDb,
} from '../../infrastructure/aws/dynamodb-client'
import { createSecretsManagerClient } from '../../infrastructure/aws/secrets-manager-client'
import { createProductionSlackIngestDependencies } from './slack-ingest'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { DynamoDbCollectionsStore, InMemoryCollectionsStore } from '../../modules/collections'
import { DynamoDbInboxDigestStore, DynamoDbSavedUpdateFeedsStore, InMemorySavedUpdateFeedsStore, DynamoDbUpdateFeedReadStateStore, InMemoryUpdateFeedReadStateStore, DynamoDbUpdateFeedDigestStore, InMemoryUpdateFeedDigestStore } from '../../modules/update-feed'
import {
  recordApiAccess,
  recordApiError,
  recordClientError,
} from '../../infrastructure/observability/api-observability'
import { createXrayApiAccessRecorder } from '../../infrastructure/observability/xray-request-subsegment'
import { createDynamoDbReadinessProbe } from '../../infrastructure/observability/readiness'
import {
  createStaticRuntimeControlProvider,
  runtimeControlAllowsAiAssistance,
  type RuntimeControlProvider,
} from '../../infrastructure/runtime/runtime-control'
import { getSafeRuntimeControlSnapshot } from './runtime-control-safety'
import {
  createProductionRuntimeControlProvider,
  createProductionRuntimeControlObservationRecorder,
} from './runtime-control'
import { createCognitoClient } from '../../modules/authentication'
import {
  DynamoDbCustomerClient,
  InMemoryCustomerClient,
} from '../../modules/customers'
import {
  DynamoDbAnalyticsRepository,
  InMemoryAnalyticsRepository,
} from '../../modules/analytics/analytics'
import {
  calculateAuditExpiresAt,
  createAuditEvent,
  createMutationAuditContext,
  DynamoDbAuditEventsClient,
  getConfiguredAuditRetentionDays,
  getConfiguredAuditTableName,
  type AuditEventV1,
} from '../../modules/audit/audit'
import { DynamoDbAutomationRepository } from '../../modules/automation'
import { SecretsManagerAutomationInboundWebhookSecretStore } from '../../modules/automation'
import { DynamoDbCollaborationClient } from '../../modules/collaboration/collaboration'
import { createDynamoDbDeveloperPlatformAdapters } from '../../modules/developer-platform/adapter-out/dynamodb/developer-platform-adapters'
import { createInMemoryDeveloperPlatformAdapters } from '../../modules/developer-platform/adapter-out/in-memory/developer-platform-adapters'
import type { DeveloperPlatformTransactionPort } from '../../modules/developer-platform/adapter-out/dynamodb/developer-platform-transaction-port'
import type { IdempotencyPort } from '../../modules/developer-platform'
import {
  DynamoDbDocumentsClient,
} from '../../modules/documents/adapter-out/dynamodb/dynamo-db-documents-client'
import {
  createEnterpriseIdentityClient,
  createEnterpriseIdentityCapabilities,
} from '../../modules/enterprise-identity'
import {
  createEnterpriseSessionActivityClient,
} from '../../modules/enterprise-identity/enterprise-session-activity'
import {
  createDefaultFileProofingClient,
  type FileTypeSettingsSource,
} from '../../modules/files/file-proofing'
import {
  InMemoryFocusStateClient,
  createFocusStateClient,
} from '../../modules/focus'
import { DynamoDbPushSubscriptionStore } from '../../modules/notifications/adapter-out/dynamodb/push-subscription-store'
import { DynamoDbReminderSettingsStore } from '../../modules/notifications/adapter-out/dynamodb/reminder-settings-store'
import { DynamoDbChannelPostStore } from '../../modules/notifications/adapter-out/dynamodb/channel-post-store'
import { SecretsManagerSlackDestinationSecretStore } from '../../modules/notifications/adapter-out/secrets-manager/slack-destination-secret-store'
import { createSlackTestMessageSender } from '../../modules/notifications/adapter-out/slack/slack-channel-post-sender'
import { getConfiguredNotificationsTableName } from '../../modules/notifications/notifications'
import {
  DynamoDbAgentRunArtifactStatusStore,
  DynamoDbAgentRunStore,
  DynamoDbAgentRunUsageStore,
  InMemoryAgentRunArtifactStatusStore,
  InMemoryAgentRunStore,
  InMemoryAgentRunUsageStore,
  disabledAgentTelemetryAnalyticsSink,
} from '../../modules/agent-runs'
import { DynamoDbNotificationsClient } from '../../modules/notifications/notifications'
import {
  DynamoDbPlanningClient,
  InMemoryPlanningClient,
} from '../../modules/planning/planning'
import { DynamoDbRealtimeTicketsClient } from '../../modules/realtime/realtime-ticket'
import { createDefaultRequestIntakeClient } from '../../modules/request-intake/request-intake'
import {
  DynamoDbTriageClient,
  TriageError,
  type TriageActionReferenceValidator,
  type TriageAdmissionValidator,
  type TriageConfigurationReferenceValidator,
} from '../../modules/triage'
import { DynamoDbWorkspaceAccessClient } from '../../modules/workspace-access'
import {
  createDefaultWorkItemImportExecutionStore,
  createDefaultWorkItemImportQueue,
  createDefaultWorkItemImportSourceStore,
} from '../../modules/work-items/work-item-import-aws'
import {
  DEFAULT_WORK_ITEM_CONFIGURATION,
  DynamoDbWorkItemConfigurationClient,
  type MutateWorkItemRelationInput,
  type WorkItemConfigurationClient,
} from '../../modules/work-items/work-item-configuration'
import {
  DynamoDbTeamPortfolioSnapshotStore,
  InMemoryTeamPortfolioSnapshotStore,
} from '../../modules/portfolio-dashboard'
import {
  DynamoDbCycleScheduleBaselineStore,
  InMemoryCycleScheduleBaselineStore,
} from '../../modules/planning'
import {
  DynamoDbProjectScheduleBaselineStore,
  DynamoDbTeamIssuesClient,
  DynamoDbWorkItemWebLinkStore,
  InMemoryProjectScheduleBaselineStore,
  InMemoryWorkItemWebLinkStore,
  createWorkItemRevisionConditionCheck,
  isTeamIssueNotFoundError,
  type TeamIssuesClient,
  type TriageDuplicateContextTransactionContribution,
  type WorkItemImportQueue,
  type WorkItemImportSourceStore,
} from '../../modules/work-items'
import {
  DynamoDbProjectDirectoryClient,
  ProjectDataError,
  normalizeProjectMemberKey,
} from '../../modules/directory'
import {
  DynamoDbWorkCalendarStore,
  InMemoryWorkCalendarStore,
  createProductionTenantExportDownloadClient,
  createTenantProfileRevisionConditionCheck,
  type TenantLifecycleEnforcement,
} from '../../modules/tenant-administration'
import { loadServerDynamoDbResourceConfig } from '../../infrastructure/config/server-resource-config'
import { DynamoDbWorkspaceSearchClient } from '../../modules/workspace-search/workspace-search'
import {
  TRIAGE_NON_GUEST_MEMBER_CONDITION_OPTIONS,
  createTriageAdmissionValidator,
  createTriageOwnerProjectConditionChecks,
  type TriageOwnerProjectReference,
} from './triage-admission'

export { createTriageAdmissionValidator }
import { createProductionQueueWebhookDeliveryMessage } from './webhook'
import {
  DynamoDbTimeTrackingRepository,
  InMemoryTimeTrackingRepository,
  TimeTrackingService,
  type TimeTrackingCategorySource,
  type TimeTrackingIdempotencyPort,
} from '../../modules/time-tracking'
import {
  createProductionTenantAvailability,
  createProductionTenantWorkspaceAccess,
} from './tenant-administration'
import {
  CapacityPlanningError,
  CapacityPlanningService,
  DynamoDbCapacityPlanningRepository,
  WORKLOAD_ESTIMATES_LIMIT_EXCEEDED,
  CalendarTimeOffRefresher,
  DynamoDbMemberTimeOffRepository,
  InMemoryCapacityPlanningRepository,
  InMemoryMemberTimeOffRepository,
  MemberTimeOffService,
  MicrosoftGraphOutlookCalendarReader,
  SecretsManagerOutlookCalendarConfigSource,
  GoogleCalendarConnectionService,
  GoogleCalendarTimeOffReader,
  HttpGoogleCalendarApi,
  InMemoryGoogleCalendarCredentialRepository,
  createLocalCalendarCredentialCipher,
  type CapacityPlanningDataSource,
} from '../../modules/capacity-planning'
import { createGoogleCalendarPorts, LOCAL_DEVELOPMENT_CALENDAR_CREDENTIAL_KEY, type GoogleCalendarPorts } from './google-calendar-ports'
import { createConfiguredAuditExportService } from './audit-export'
import { listTeamWorkItemEffort } from '../../api/shared/work-item-effort'
import {
  createConnectorPullRequestPresence,
  createConnectorPullRequestStatusReader,
} from '../../api/shared/agent-run-artifact-status-access'
import { developerPlatformDependencies } from '../../api/shared/app-dependencies'

/**
 * Projects shared idempotency reservation and transaction-completion capabilities
 * into the time-tracking application port.
 *
 * @param idempotency - Shared durable reservation and replay capability.
 * @param transactions - Shared DynamoDB transaction contribution capability.
 * @returns A time-tracking-specific idempotency port.
 */
function createTimeTrackingIdempotencyPort(
  idempotency: IdempotencyPort,
  transactions: DeveloperPlatformTransactionPort,
): TimeTrackingIdempotencyPort {
  const prepareCompletion = transactions.prepareIdempotencyCompletionTransactWrite
  return {
    reserveIdempotency: (request) => idempotency.reserveIdempotency(request),
    completeIdempotency: (request) => idempotency.completeIdempotency(request),
    releaseIdempotency: (request) => idempotency.releaseIdempotency(request),
    readIdempotencyOutcome: (request) => idempotency.readIdempotencyOutcome(request),
    ...(prepareCompletion
      ? {
          prepareIdempotencyCompletion: async (request) =>
            (await prepareCompletion.call(transactions, request)).transactWriteItem,
        }
      : {}),
  }
}

/**
 * Creates the configured immutable audit event adapter.
 *
 * @returns A DynamoDB-backed audit event client.
 */
export function createAuditEventsClient(): DynamoDbAuditEventsClient {
  const dynamoDbClient = createDynamoDbClient()

  return new DynamoDbAuditEventsClient(
    createDynamoDbDocumentClient(dynamoDbClient),
    getConfiguredAuditTableName() ?? 'mukuroji-audit-events',
    {},
    dynamoDbClient,
    shouldBootstrapLocalDynamoDb(),
  )
}

/**
 * Creates the configured Work Item configuration adapter.
 *
 * @returns A DynamoDB-backed Work Item configuration client.
 */
export function createWorkItemConfigurationClient(): WorkItemConfigurationClient {
  const config = loadServerConfig()
  const dynamoDbClient = createDynamoDbClient()
  const workItemTableName =
    config.environment.WORK_ITEMS_TABLE_NAME ??
    'mukuroji-team-issues-local'

  return new DynamoDbWorkItemConfigurationClient(
    config.environment.WORK_ITEM_CONFIGURATION_TABLE_NAME ??
      'mukuroji-work-item-configuration-local',
    workItemTableName,
    createDynamoDbDocumentClient(dynamoDbClient),
    dynamoDbClient,
    shouldBootstrapLocalDynamoDb(),
    getConfiguredAuditTableName() ?? 'mukuroji-audit-events',
  )
}

/**
 * Creates the configured Automation adapter.
 *
 * @returns A DynamoDB-backed Automation repository.
 */
export function createAutomationRepository(): DynamoDbAutomationRepository {
  const config = loadServerConfig()
  const dynamoDbClient = createDynamoDbClient()

  return new DynamoDbAutomationRepository(
    config.environment.AUTOMATION_TABLE_NAME ??
      'mukuroji-automation-local',
    createDynamoDbDocumentClient(dynamoDbClient),
    dynamoDbClient,
    shouldBootstrapLocalDynamoDb(),
  )
}

/**
 * Creates the configured inbound Webhook secret-store adapter.
 *
 * @returns A Secrets Manager-backed secret store using centralized server configuration.
 */
export function createAutomationInboundWebhookSecretStore(
): SecretsManagerAutomationInboundWebhookSecretStore {
  return new SecretsManagerAutomationInboundWebhookSecretStore(
    createSecretsManagerClient(),
  )
}

/**
 * Creates the configured Planning adapter.
 *
 * @returns A DynamoDB-backed Planning client.
 */
export function createPlanningClient(): DynamoDbPlanningClient {
  const config = loadServerConfig()
  const dynamoDbClient = createDynamoDbClient()
  const workItemTableName =
    config.environment.WORK_ITEMS_TABLE_NAME ??
    'mukuroji-team-issues-local'

  return new DynamoDbPlanningClient(
    config.environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
    createPlanningRevisionFenceWriterDynamoDbDocumentClient(
      dynamoDbClient,
      config,
    ),
    dynamoDbClient,
    shouldBootstrapLocalDynamoDb(),
    () => new Date(),
    workItemTableName,
  )
}

/**
 * Builds the Project retrospective store on the Planning table (ADR 0130).
 *
 * @returns The DynamoDB-backed store.
 */
function createProjectRetrospectiveStore() {
  const config = loadServerConfig()
  const auditTableName = getConfiguredAuditTableName()
  if (config.production && !auditTableName) {
    throw new Error('AUDIT_EVENTS_TABLE_NAME must be set for retrospective audit writes.')
  }
  return new DynamoDbProjectRetrospectiveStore(
    config.environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
    createDynamoDbDocumentClient(),
    auditTableName,
  )
}

/**
 * Builds the decision log store. Every decision write carries its audit event in the same
 * transaction, so production refuses to start without the audit table (ADR 0114).
 *
 * @returns The DynamoDB store.
 * @throws Error in production when `AUDIT_EVENTS_TABLE_NAME` is not set.
 */
function createProjectDecisionLogStore() {
  const config = loadServerConfig()
  const auditTableName = getConfiguredAuditTableName()
  if (config.production && !auditTableName) {
    throw new Error('AUDIT_EVENTS_TABLE_NAME must be set for decision log audit writes.')
  }
  return new DynamoDbProjectDecisionLogStore(
    config.environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
    createDynamoDbDocumentClient(),
    auditTableName,
  )
}
/**
 * Creates the configured Analytics repository.
 *
 * @returns A DynamoDB-backed Analytics repository.
 */
export function createAnalyticsRepository(): DynamoDbAnalyticsRepository {
  const config = loadServerConfig()
  const dynamoDbClient = createDynamoDbClient()
  const tableName = config.environment.ANALYTICS_TABLE_NAME
  if (config.production && !tableName) {
    throw new Error('ANALYTICS_TABLE_NAME must be set for durable analytics storage.')
  }

  return new DynamoDbAnalyticsRepository(
    tableName ?? 'mukuroji-analytics-local',
    createDynamoDbDocumentClient(dynamoDbClient),
    {
      scheduleDueIndexName:
        config.environment.ANALYTICS_SCHEDULE_INDEX_NAME ?? 'ScheduleDueIndex',
    },
  )
}

/**
 * Creates the configured durable time tracking service.
 *
 * @param idempotency - Optional shared receipt store used for mutation replay.
 * @param categories - Optional Workspace work category reader; the built-in categories when omitted.
 * @returns A configured time tracking service.
 */
export function createTimeTrackingService(
  idempotency?: TimeTrackingIdempotencyPort,
  categories?: TimeTrackingCategorySource,
): TimeTrackingService {
  const config = loadServerConfig()
  const dynamoDbClient = createDynamoDbClient()
  const tableName = config.environment.ANALYTICS_TABLE_NAME
  const auditTableName = getConfiguredAuditTableName()
  if (config.production && !tableName) {
    throw new Error('ANALYTICS_TABLE_NAME must be set for durable time tracking storage.')
  }
  if (config.production && !auditTableName) {
    throw new Error('AUDIT_EVENTS_TABLE_NAME must be set for time tracking audit writes.')
  }
  return new TimeTrackingService(
    new DynamoDbTimeTrackingRepository(
      tableName ?? 'mukuroji-analytics-local',
      createDynamoDbDocumentClient(dynamoDbClient),
    ),
    {
      audit: {
        tableName: auditTableName ?? 'mukuroji-audit-events',
        retentionDays: getConfiguredAuditRetentionDays(),
      },
      ...(idempotency ? { idempotency } : {}),
      ...(categories ? { categories } : {}),
      estimates: {
        async listPlannedEffort(workspaceId, teamId) {
          // Archived Work Items keep their estimate, because their recorded time still counts in reports.
          return new Map((await listTeamWorkItemEffort(workspaceId, teamId, { includeArchived: true })).flatMap((effort) =>
            effort.plannedEffortMinutes === undefined ? [] : [[effort.workItemId, effort.plannedEffortMinutes] as const]
          ))
        },
      },
    },
  )
}

/** Creates capacity-planning source adapters backed by the shared time-tracking service. */
function createCapacityPlanningDataSource(
  timeTrackingService: TimeTrackingService,
): CapacityPlanningDataSource {
  return {
    async listTimeEntries(input) {
      const entries = await timeTrackingService.listAllEntries(input)
      return entries.map((entry) => ({
        memberId: entry.userId,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        ...(entry.workItemId ? { workItemId: entry.workItemId } : {}),
        startAt: entry.startAt,
        endAt: entry.endAt,
        durationMinutes: entry.durationMinutes,
        status: entry.status,
      }))
    },
    async listEstimates(workspaceId, teamId) {
      const efforts = await listTeamWorkItemEffort(workspaceId, teamId).catch((error: unknown) => {
        if (error instanceof ProjectDataError && error.code === 'WorkItemListLimitExceeded') {
          throw new CapacityPlanningError(413, WORKLOAD_ESTIMATES_LIMIT_EXCEEDED, error.message)
        }
        throw error
      })
      return efforts.map((effort) => ({
        workItemId: effort.workItemId,
        ...(effort.plannedEffortMinutes === undefined ? {} : { estimateMinutes: effort.plannedEffortMinutes }),
        ...(effort.remainingEffortMinutes === undefined ? {} : { remainingEffortMinutes: effort.remainingEffortMinutes }),
        ...(effort.projectId ? { projectId: effort.projectId } : {}),
        ...(effort.window ? { window: effort.window } : {}),
        ...(effort.contributors ? { contributors: effort.contributors } : {}),
      }))
    },
  }
}

/**
 * Creates in-memory capacity-planning services for isolated tests.
 *
 * @param timeTrackingService - Shared time tracking.
 * @returns Services backed by in-memory stores.
 */
function createInMemoryCapacityPlanningDependencies(
  timeTrackingService: TimeTrackingService,
): CapacityPlanningDependencies {
  const memberTimeOffRepository = new InMemoryMemberTimeOffRepository()
  const memberTimeOffService = new MemberTimeOffService(memberTimeOffRepository)
  return {
    calendarTimeOffRefresher: new CalendarTimeOffRefresher([], memberTimeOffService),
    // No OAuth client, so isolated tests see Google Calendar as not connectable.
    googleCalendarConnection: new GoogleCalendarConnectionService({
      config: { read: async () => undefined },
      repository: new InMemoryGoogleCalendarCredentialRepository(memberTimeOffRepository),
      cipher: createLocalCalendarCredentialCipher(LOCAL_DEVELOPMENT_CALENDAR_CREDENTIAL_KEY),
      api: new HttpGoogleCalendarApi(),
      timeOff: memberTimeOffService,
    }),
    capacityPlanningService: new CapacityPlanningService(
      new InMemoryCapacityPlanningRepository(),
      createCapacityPlanningDataSource(timeTrackingService),
      { timeOff: memberTimeOffService },
    ),
    memberTimeOffService,
  }
}

/**
 * Creates the calendar reader of the deployment: Outlook through the organization's app
 * registration, and Google Calendar through each member's own connection (ADR 0135).
 *
 * @param memberTimeOffService - Store the reads are written to.
 * @param google - Google Calendar ports.
 * @returns The refresher.
 */
export function createCalendarTimeOffRefresher(memberTimeOffService: MemberTimeOffService, google: GoogleCalendarPorts): CalendarTimeOffRefresher {
  return new CalendarTimeOffRefresher([
    new MicrosoftGraphOutlookCalendarReader(new SecretsManagerOutlookCalendarConfigSource(createSecretsManagerClient())),
    new GoogleCalendarTimeOffReader(google),
  ], memberTimeOffService)
}

/** Creates the capacity-planning services using durable state and shared time tracking. */
export function createCapacityPlanningDependencies(
  timeTrackingService: TimeTrackingService,
): CapacityPlanningDependencies {
  const config = loadServerConfig()
  const dynamoDbClient = createDynamoDbClient()
  const tableName = config.environment.CAPACITY_PLANNING_TABLE_NAME
  if (config.production && !tableName) {
    throw new Error('CAPACITY_PLANNING_TABLE_NAME must be set for durable capacity planning storage.')
  }
  const documentClient = createDynamoDbDocumentClient(dynamoDbClient)
  const resolvedTableName = tableName ?? 'mukuroji-capacity-planning-local'
  const memberTimeOffService = new MemberTimeOffService(
    new DynamoDbMemberTimeOffRepository(resolvedTableName, documentClient),
  )
  const google = createGoogleCalendarPorts(resolvedTableName, documentClient, config.environment, config.production)
  return {
    calendarTimeOffRefresher: createCalendarTimeOffRefresher(memberTimeOffService, google),
    googleCalendarConnection: new GoogleCalendarConnectionService({ ...google, timeOff: memberTimeOffService }),
    capacityPlanningService: new CapacityPlanningService(
      new DynamoDbCapacityPlanningRepository(resolvedTableName, documentClient, getConfiguredAuditTableName()),
      createCapacityPlanningDataSource(timeTrackingService),
      { timeOff: memberTimeOffService },
    ),
    memberTimeOffService,
  }
}

/**
 * Creates an in-memory default Work Item configuration port for isolated tests.
 *
 * @returns A Work Item configuration client initialized from the default schema.
 */
export function createDefaultWorkItemConfigurationClient(): WorkItemConfigurationClient {
  const createResolved = (
    scopeType: 'workspace' | 'team',
    scopeId: string,
  ): ResolvedWorkItemConfiguration => ({
    configuration: {
      ...structuredClone(DEFAULT_WORK_ITEM_CONFIGURATION),
      scopeType,
      scopeId,
    },
    inheritedFrom: 'default',
  })

  return {
    async getWorkspaceConfiguration(workspaceId) {
      return createResolved('workspace', workspaceId)
    },
    async getTeamConfiguration(_workspaceId, teamId) {
      return createResolved('team', teamId)
    },
    async saveWorkspaceConfiguration(workspaceId, configuration, usageCheck) {
      await usageCheck()
      return {
        configuration: {
          ...structuredClone(configuration),
          scopeType: 'workspace',
          scopeId: workspaceId,
          revision: configuration.revision + 1,
        },
      }
    },
    async saveTeamConfiguration(_workspaceId, teamId, configuration, usageCheck) {
      await usageCheck()
      return {
        configuration: {
          ...structuredClone(configuration),
          scopeType: 'team',
          scopeId: teamId,
          revision: configuration.revision + 1,
        },
      }
    },
    async listRelations() {
      return { relations: [], graphRevision: 0 }
    },
    async listRelationGraph() {
      return { relations: [], graphRevision: 0 }
    },
    async createRelation(_workspaceId, _teamId, input) {
      return createDefaultRelationMutationResponse(input)
    },
    async deleteRelation(_workspaceId, _teamId, input) {
      return createDefaultRelationMutationResponse(input)
    },
    async replaceParent(_workspaceId, _teamId, input) {
      return {
        previousParentWorkItemId: input.currentParent?.workItemId ?? null,
        parentWorkItemId: input.nextParent?.workItemId ?? null,
        graphRevision: input.expectedGraphRevision + 1,
      }
    },
  }
}

/**
 * Creates the symmetric relation response used by the in-memory test adapter.
 *
 * @param input - Requested Work Item relation mutation.
 * @returns The relation, reciprocal relation, and next graph revision.
 */
function createDefaultRelationMutationResponse(
  input: MutateWorkItemRelationInput,
): WorkItemRelationMutationResponse {
  const reciprocalTypes: Record<WorkItemRelationType, WorkItemRelationType> = {
    parent: 'child',
    child: 'parent',
    blocks: 'blockedBy',
    blockedBy: 'blocks',
    related: 'related',
    duplicate: 'duplicate',
  }

  return {
    relation: {
      sourceWorkItemId: input.sourceWorkItemId,
      targetWorkItemId: input.targetWorkItemId,
      type: input.type,
    },
    reciprocalRelation: {
      sourceWorkItemId: input.targetWorkItemId,
      targetWorkItemId: input.sourceWorkItemId,
      type: reciprocalTypes[input.type],
    },
    graphRevision: input.expectedGraphRevision + 1,
  }
}

/**
 * Creates the production authentication adapter bundle.
 *
 * @returns Authentication dependencies backed by the configured Cognito adapter.
 */
export function createProductionAuthenticationDependencies(): AuthenticationDependencies {
  return { cognito: createCognitoClient() }
}

/**
 * Creates the production Workspace and Enterprise Identity adapter bundle.
 *
 * @returns Workspace dependencies backed by configured production adapters.
 */
export function createProductionWorkspaceDependencies(): WorkspaceDependencies {
  const enterpriseIdentityClient = createEnterpriseIdentityClient()
  const { tenantAdministration, workspaceAccess } =
    createProductionTenantWorkspaceAccess()
  const auditEvents = createAuditEventsClient()
  const auditExports = createConfiguredAuditExportService({
    readEvents: (query) => auditEvents.query(query),
    countEvents: (query) => auditEvents.countEventsConsistently(query),
  })
  return {
    customers: new DynamoDbCustomerClient(),
    projectDirectory: new DynamoDbProjectDirectoryClient(),
    auditEvents,
    ...(auditExports ? { auditExports } : {}),
    workspaceAccess,
    enterpriseIdentity: createEnterpriseIdentityCapabilities(enterpriseIdentityClient),
    enterpriseSessionActivity: createEnterpriseSessionActivityClient(),
    enterpriseIdentityProviderConnectionTester: testEnterpriseIdentityProviderConnection,
    tenantAdministration,
    nationalHolidays: createProductionJapanesePublicHolidayDates(),
    workCalendars: new DynamoDbWorkCalendarStore(
      loadServerDynamoDbResourceConfig().tenantAdministrationTableName,
      createDynamoDbDocumentClient(createDynamoDbClient()),
    ),
    tenantExportDownload: createProductionTenantExportDownloadClient(),
    tenantLifecycleEnforcement: tenantAdministration,
  }
}

/**
 * Creates the reader of the File types each Workspace accepts, from its tenant profile.
 *
 * @param tenantAdministration - Tenant administration client that reads the profile.
 * @returns A reader that returns the defaults only when the Workspace has no saved settings; any
 *   read failure propagates so that uploads fail closed.
 */
function createFileTypeSettingsSource(
  tenantAdministration: WorkspaceDependencies['tenantAdministration'],
): FileTypeSettingsSource {
  return {
    readFileTypeSettings: async (workspaceId) =>
      (await tenantAdministration.getProfile(workspaceId))?.fileTypes ??
        DEFAULT_WORKSPACE_FILE_TYPE_SETTINGS,
  }
}

/**
 * Creates the production Work Item and collaboration adapter bundle.
 *
 * @param fileTypeSettings - Reader of the File types each Workspace accepts; the defaults when omitted.
 * @returns Work Item dependencies backed by configured production adapters.
 */
export function createProductionWorkItemDependencies(
  fileTypeSettings?: FileTypeSettingsSource,
): WorkItemDependencies {
  const teamIssues = new DynamoDbTeamIssuesClient()
  const projectDirectory = new DynamoDbProjectDirectoryClient()
  const workspaceAccess = new DynamoDbWorkspaceAccessClient()
  const triageAdmissionValidator = createTriageAdmissionValidator(
    projectDirectory,
    workspaceAccess,
  )
  const triage = createTriageClient(
    teamIssues,
    triageAdmissionValidator,
    createTriageConfigurationReferenceValidator(projectDirectory, workspaceAccess),
    createTriageActionReferenceValidator(projectDirectory, workspaceAccess),
  )
  return {
    teamIssues,
    realtimeTickets: new DynamoDbRealtimeTicketsClient(),
    collaboration: new DynamoDbCollaborationClient(),
    fileProofing: createDefaultFileProofingClient(fileTypeSettings),
    notifications: new DynamoDbNotificationsClient(),
    pushSubscriptions: new DynamoDbPushSubscriptionStore(
      createDynamoDbDocumentClient(),
      loadServerConfig().environment.PUSH_SUBSCRIPTIONS_TABLE_NAME ?? 'mukuroji-push-subscriptions-local',
    ),
    teamReminderSettings: new DynamoDbReminderSettingsStore(
      createDynamoDbDocumentClient(),
      getConfiguredNotificationsTableName(),
    ),
    channelDestinations: new DynamoDbChannelPostStore(
      createDynamoDbDocumentClient(),
      getConfiguredNotificationsTableName(),
      loadServerConfig().environment.MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY || undefined,
    ),
    notificationDestinationSecrets: new SecretsManagerSlackDestinationSecretStore(createSecretsManagerClient()),
    notificationDestinationTestSender: createSlackTestMessageSender(),
    agentRuns: new DynamoDbAgentRunStore(
      createDynamoDbDocumentClient(),
      loadServerConfig().environment.AGENT_RUNS_TABLE_NAME ?? 'mukuroji-agent-runs-local',
    ),
    agentRunUsage: new DynamoDbAgentRunUsageStore(
      createDynamoDbDocumentClient(),
      loadServerConfig().environment.AGENT_RUNS_TABLE_NAME ?? 'mukuroji-agent-runs-local',
    ),
    agentTelemetryAnalytics: createAgentTelemetryAnalyticsSink(loadServerConfig().environment),
    agentRunArtifactStatuses: new DynamoDbAgentRunArtifactStatusStore(
      createDynamoDbDocumentClient(),
      loadServerConfig().environment.AGENT_RUNS_TABLE_NAME ?? 'mukuroji-agent-runs-local',
    ),
    pullRequestStatusReader: createConnectorPullRequestStatusReader({
      listConnectors: (workspaceId) => developerPlatformDependencies.connectors.listConnectors(workspaceId),
      getEngine: requireConfiguredConnectorSyncEngine,
    }),
    pullRequestConnectorPresence: createConnectorPullRequestPresence({
      listConnectors: (workspaceId) => developerPlatformDependencies.connectors.listConnectors(workspaceId),
    }),
    focusState: createFocusStateClient(),
    workspaceSearch: new DynamoDbWorkspaceSearchClient(),
    documents: new DynamoDbDocumentsClient(),
    workspaceSearchProjectionEnabled: shouldEnableWorkspaceSearchProjection(),
    workItemConfigurations: createWorkItemConfigurationClient(),
    planning: createPlanningClient(),
    updateFeedReadState: new DynamoDbUpdateFeedReadStateStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
    ),
    savedUpdateFeeds: new DynamoDbSavedUpdateFeedsStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
    ),
    projectRaidLogs: new DynamoDbProjectRaidLogStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    projectDecisionLogs: createProjectDecisionLogStore(),
    projectRetrospectives: createProjectRetrospectiveStore(),
    projectExpenses: new DynamoDbProjectExpenseStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    calendarFeeds: new DynamoDbCalendarFeedStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
      loadServerConfig().environment.MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY || undefined,
    ),
    githubIntegration: createProductionGitHubIntegrationDependencies(),
    projectStatusShares: new DynamoDbProjectStatusShareStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    projectWeeklyReportForms: new DynamoDbProjectWeeklyReportFormStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    weeklyReports: new DynamoDbWeeklyReportStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
      loadServerConfig().environment.MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY || undefined,
    ),
    scheduleBaselines: new DynamoDbProjectScheduleBaselineStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    workItemWebLinks: new DynamoDbWorkItemWebLinkStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    portfolioSnapshots: new DynamoDbTeamPortfolioSnapshotStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    cycleScheduleBaselines: new DynamoDbCycleScheduleBaselineStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      getConfiguredAuditTableName(),
    ),
    collections: new DynamoDbCollectionsStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
      [],
      (workspaceId, fence) => createWorkItemRevisionConditionCheck(
        loadServerConfig().environment.WORK_ITEMS_TABLE_NAME ?? 'mukuroji-team-issues-local',
        workspaceId,
        fence.teamId,
        fence.issueId,
        fence.revision,
      ),
    ),
    updateFeedDigest: new DynamoDbUpdateFeedDigestStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      createDynamoDbDocumentClient(),
    ),
    inboxDigestSettings: new DynamoDbInboxDigestStore(
      loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      loadServerConfig().environment.NOTIFICATIONS_TABLE_NAME ?? 'mukuroji-notifications-local',
      createDynamoDbDocumentClient(),
    ),
    requestIntake: createDefaultRequestIntakeClient(
      createProductionTenantAvailability(),
      async (entry) => await triage.prepareEntryAdmission(entry),
    ),
    triage,
    analytics: createAnalyticsRepository(),
  }
}

/** Stable prompt template version retained with every production generation. */
const AI_ASSISTANCE_PROMPT_VERSION = 'ai-assistance-v1'

/** Default audit retention applied before a Workspace writes an explicit policy. */
const DEFAULT_AI_ASSISTANCE_RETENTION_DAYS = 30

/** Default unique generation-key limit per Workspace and UTC minute. */
const DEFAULT_AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE = 32

/** Default unique generation-key limit per member and UTC minute. */
const DEFAULT_AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE = 4

/** Default conservative Workspace token-reservation cap per UTC minute. */
const DEFAULT_AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE = 32_000_000

/** Default conservative member token-reservation cap per UTC minute. */
const DEFAULT_AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE = 4_000_000

/** Default worst-case input-plus-output token charge for one unique key. */
const DEFAULT_AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION = 1_000_000

/**
 * Creates a service proxy that initializes Bedrock and persistence only on first AI use.
 *
 * @param createService - Factory for the complete production service.
 * @returns A lazy service implementing the complete AI assistance application port.
 */
function createLazyAiAssistanceService(
  createService: () => AiAssistanceService,
): AiAssistanceService {
  let service: AiAssistanceService | undefined

  /** Resolves the production service once for this application dependency graph. */
  function resolveService(): AiAssistanceService {
    service ??= createService()
    return service
  }

  return {
    getPolicy: (actor) => resolveService().getPolicy(actor),
    updatePolicy: (actor, request, authorization) =>
      resolveService().updatePolicy(actor, request, authorization),
    getUsage: (actor, month) => resolveService().getUsage(actor, month),
    getPreference: (actor) => resolveService().getPreference(actor),
    updatePreference: (actor, request, authorization) =>
      resolveService().updatePreference(actor, request, authorization),
    generate: (actor, request, authorization, idempotencyKey, requestStartedAtMs) =>
      resolveService().generate(
        actor,
        request,
        authorization,
        idempotencyKey,
        requestStartedAtMs,
      ),
    generateWithMetadata: (
      actor,
      request,
      authorization,
      idempotencyKey,
      requestStartedAtMs,
    ) => {
      return resolveService().generateWithMetadata(
        actor,
        request,
        authorization,
        idempotencyKey,
        requestStartedAtMs,
      )
    },
    getGeneration: (actor, generationId, authorization) =>
      resolveService().getGeneration(actor, generationId, authorization),
    decideGeneration: (actor, generationId, request, authorization) =>
      resolveService().decideGeneration(
        actor,
        generationId,
        request,
        authorization,
      ),
    createFeedback: (actor, generationId, request, authorization, idempotencyKey) =>
      resolveService().createFeedback(
        actor,
        generationId,
        request,
        authorization,
        idempotencyKey,
      ),
  }
}

/**
 * Parses a comma-separated deployment model allowlist without accepting empty entries.
 *
 * @param value - Optional environment value bound by CDK or local configuration.
 * @param defaultModelId - Model used when local development omits an allowlist.
 * @returns Stable unique model identifiers in configuration order.
 */
function readAiAssistanceAllowedModelIds(
  value: string | undefined,
  defaultModelId: string,
): string[] {
  if (value === undefined) return [defaultModelId]
  const modelIds = value.split(',').map((entry) => entry.trim())
  if (modelIds.length === 0 || modelIds.some((entry) => entry.length === 0)) {
    throw new TypeError(
      'AI_ASSISTANCE_ALLOWED_MODEL_IDS must contain only non-empty model IDs.',
    )
  }
  return [...new Set(modelIds)]
}

/**
 * Parses one optional positive safe-integer AI budget setting.
 *
 * @param value - Optional environment value.
 * @param name - Environment variable name used in the safe configuration error.
 * @param fallback - Reviewed deployment default used when the value is absent.
 * @returns Validated positive safe integer.
 */
function readAiAssistanceBudgetInteger(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined) return fallback
  const normalized = value.trim()
  if (!/^[1-9]\d*$/u.test(normalized)) {
    throw new TypeError(`${name} must be a positive integer.`)
  }
  const parsed = Number(normalized)
  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError(`${name} must be a positive safe integer.`)
  }
  return parsed
}

/**
 * Parses one optional positive deployment-reviewed Bedrock token price.
 *
 * @param value - Optional environment value in USD per one million tokens.
 * @param name - Environment variable name used in the safe configuration error.
 * @returns Validated finite positive price, or undefined when not configured.
 */
function readAiAssistanceTokenPrice(
  value: string | undefined,
  name: string,
): number | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim()
  if (!/^(?:0\.[0-9]*[1-9][0-9]*|[1-9][0-9]*(?:\.[0-9]+)?)$/u.test(normalized)) {
    throw new TypeError(`${name} must be a positive decimal number.`)
  }
  const parsed = Number(normalized)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000_000) {
    throw new TypeError(`${name} must be a positive decimal number.`)
  }
  return parsed
}

/**
 * Creates the append-only audit writer used for AI policy transitions.
 *
 * @param auditEvents - Existing Workspace audit event persistence.
 * @param store - DynamoDB store used for atomic policy and audit persistence.
 * @returns Application audit boundary that records redacted before/after policy state.
 */
function createAiAssistancePolicyAudit(
  auditEvents: AuditEventsClient,
  store: DynamoDbAiAssistanceStore,
): AiAssistancePolicyAudit {
  /** Creates one immutable, policy-only audit event. */
  function createPolicyAuditEvent(input: AiAssistancePolicyAuditInput): AuditEventV1 {
    const occurredAt = new Date().toISOString()
    const context = createMutationAuditContext({
      workspaceId: input.workspaceId,
      actor: { id: input.actorId, kind: input.actorKind },
      idempotencyKey: `ai-assistance-policy:${input.workspaceId}:${input.nextPolicy.revision}`,
      request: {
        method: 'PUT',
        path: '/api/ai-assistance/policy',
        body: {
          expectedRevision: input.previousPolicy.revision,
          revision: input.nextPolicy.revision,
        },
      },
      source: {
        kind: 'api',
        method: 'PUT',
        route: '/api/ai-assistance/policy',
      },
      occurredAt,
    })
    return createAuditEvent({
      context,
      eventType: 'ai-assistance.policy.updated',
      entity: { type: 'workspace', id: input.workspaceId },
      target: { type: 'workspace', id: input.workspaceId },
      action: 'updated',
      before: input.previousPolicy,
      after: input.nextPolicy,
      summary: 'AI assistance policy was updated.',
      metadata: {
        previousRevision: input.previousPolicy.revision,
        revision: input.nextPolicy.revision,
      },
      expiresAt: calculateAuditExpiresAt(
        occurredAt,
        getConfiguredAuditRetentionDays(),
      ),
    })
  }

  /** Appends one event for non-transactional compatibility adapters. */
  async function recordEvent(input: AiAssistancePolicyAuditInput): Promise<void> {
    if (!auditEvents.putEvent) {
      throw new Error('AI assistance policy audit writer is unavailable.')
    }
    await auditEvents.putEvent(createPolicyAuditEvent(input))
  }

  return {
    async record(input) {
      await recordEvent(input)
    },
    async persist(input, expectedRevision, authorizationFence) {
      // The Dynamo adapter owns the cross-table TransactWrite boundary.
      return await store.putPolicyWithAudit(
        input.workspaceId,
        input.memberId,
        input.nextPolicy,
        expectedRevision,
        authorizationFence,
        createPolicyAuditEvent(input),
      )
    },
  }
}

/** Production AI dependencies resolved together on first AI use. */
type ProductionAiAssistanceRuntime = {
  /** Policy, generation, review, and feedback use cases. */
  service: AiAssistanceService
  /** Workspace provider keys; absent when AI or every external provider is disabled. */
  providerCredentials?: AiProviderCredentialService
  /** Deployment models a Workspace policy may allow. */
  availableModels: readonly AiAssistanceAvailableModel[]
}

/**
 * Creates the production AI runtime with SigV4 Bedrock, Workspace-keyed external providers, and exact model allowlists.
 *
 * AI stays disabled when neither a Bedrock model nor an external provider is
 * configured. External providers need the KMS key used for envelope encryption
 * of Workspace API keys in production.
 *
 * @param auditEvents - Existing Workspace audit persistence boundary.
 * @param runtimeControl - Runtime control whose AI switch pauses generation; always on when omitted.
 * @param createGateway - Provider gateway factory; only the API runtime links the provider SDKs.
 * @returns Service, provider key service, and model list backed by the existing Workspace Search table.
 */
function createProductionAiAssistanceRuntime(
  auditEvents: AuditEventsClient,
  runtimeControl?: RuntimeControlProvider,
  createGateway?: ProductionAiModelGatewayFactory,
): ProductionAiAssistanceRuntime {
  if (!auditEvents) {
    throw new TypeError('AI assistance audit events dependency is required.')
  }
  const config = loadServerConfig()
  const environment = config.environment
  const configuredDefaultModelId = environment.AI_ASSISTANCE_DEFAULT_MODEL_ID?.trim() || undefined
  const enabledExternalProviders = parseAiAssistanceExternalProviders(
    environment.AI_ASSISTANCE_EXTERNAL_PROVIDERS,
  )
  const externalModels = listAiAssistanceExternalModels(enabledExternalProviders)
  if (!configuredDefaultModelId && externalModels.length === 0) {
    return { service: createDisabledAiAssistanceService(), availableModels: [] }
  }
  if (createGateway === undefined) {
    // Only the API runtime links the provider SDKs; a worker never receives AI settings.
    throw new TypeError(
      'AI assistance is configured, but this runtime was built without a provider gateway.',
    )
  }
  if (environment.AWS_BEARER_TOKEN_BEDROCK !== undefined) {
    throw new TypeError(
      'AWS_BEARER_TOKEN_BEDROCK is not supported; use the Lambda execution role or the standard AWS credential chain.',
    )
  }
  const bedrockModelIds = configuredDefaultModelId === undefined
    ? []
    : readAiAssistanceAllowedModelIds(
        environment.AI_ASSISTANCE_ALLOWED_MODEL_IDS,
        configuredDefaultModelId,
      )
  if (configuredDefaultModelId !== undefined && !bedrockModelIds.includes(configuredDefaultModelId)) {
    throw new TypeError(
      'AI_ASSISTANCE_DEFAULT_MODEL_ID must be included in AI_ASSISTANCE_ALLOWED_MODEL_IDS.',
    )
  }
  if (bedrockModelIds.some((modelId) => findAiAssistanceExternalModel(modelId) !== undefined)) {
    throw new TypeError(
      'AI_ASSISTANCE_ALLOWED_MODEL_IDS must contain Bedrock model IDs, not external provider model IDs.',
    )
  }
  const externalDefaultModel = externalModels[0]
  const defaultModelId = configuredDefaultModelId ?? externalDefaultModel?.modelId
  if (defaultModelId === undefined) {
    throw new TypeError('AI assistance requires a Bedrock or external default model.')
  }
  const availableModels = createAiAssistanceAvailableModels(bedrockModelIds, externalModels)
  if (availableModels.length > AI_ASSISTANCE_MAX_AVAILABLE_MODELS) {
    throw new TypeError(
      `AI assistance can list at most ${AI_ASSISTANCE_MAX_AVAILABLE_MODELS} models; reduce AI_ASSISTANCE_ALLOWED_MODEL_IDS or AI_ASSISTANCE_EXTERNAL_PROVIDERS.`,
    )
  }
  const allowedModelIds = availableModels.map((model) => model.modelId)
  const workspaceGenerationLimitPerMinute = readAiAssistanceBudgetInteger(
    environment.AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE,
    'AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE',
    DEFAULT_AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE,
  )
  const memberGenerationLimitPerMinute = readAiAssistanceBudgetInteger(
    environment.AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE,
    'AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE',
    DEFAULT_AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE,
  )
  const workspaceTokenLimitPerMinute = readAiAssistanceBudgetInteger(
    environment.AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE,
    'AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE',
    DEFAULT_AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE,
  )
  const memberTokenLimitPerMinute = readAiAssistanceBudgetInteger(
    environment.AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE,
    'AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE',
    DEFAULT_AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE,
  )
  const worstCaseTokensPerGeneration = readAiAssistanceBudgetInteger(
    environment.AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION,
    'AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION',
    DEFAULT_AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION,
  )
  const inputTokenPrice = readAiAssistanceTokenPrice(
    environment.AI_ASSISTANCE_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD,
    'AI_ASSISTANCE_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD',
  )
  const outputTokenPrice = readAiAssistanceTokenPrice(
    environment.AI_ASSISTANCE_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD,
    'AI_ASSISTANCE_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD',
  )
  if ((inputTokenPrice === undefined) !== (outputTokenPrice === undefined)) {
    throw new TypeError(
      'AI assistance Bedrock input and output token prices must be configured together.',
    )
  }
  const tableName = environment.AI_ASSISTANCE_TABLE_NAME?.trim() ||
    environment.WORKSPACE_SEARCH_TABLE_NAME?.trim()
  if (config.production && !tableName) {
    throw new TypeError(
      'AI_ASSISTANCE_TABLE_NAME must be set for durable AI assistance storage.',
    )
  }
  const auditTableName = getConfiguredAuditTableName()
  if (config.production && !auditTableName) {
    throw new TypeError(
      'AUDIT_EVENTS_TABLE_NAME must be set for AI policy audit writes.',
    )
  }
  const configuredWorkspaceAccessTableName =
    environment.WORKSPACE_ACCESS_TABLE_NAME?.trim()
  if (config.production && !configuredWorkspaceAccessTableName) {
    throw new TypeError(
      'WORKSPACE_ACCESS_TABLE_NAME must be set for production AI policy authorization.',
    )
  }
  const workspaceAccessTableName = configuredWorkspaceAccessTableName ||
    'mukuroji-workspace-access-local'
  const enterpriseIdentityTableName = environment.ENTERPRISE_IDENTITY_TABLE_NAME?.trim()
  const defaultPolicy: AiAssistancePolicy = {
    schemaVersion: AI_ASSISTANCE_SCHEMA_VERSION,
    enabled: true,
    allowedModelIds: configuredDefaultModelId === undefined ? allowedModelIds : bedrockModelIds,
    defaultModelId,
    enabledTasks: ['triage', 'summary', 'search', 'planning', 'ask'],
    retentionDays: DEFAULT_AI_ASSISTANCE_RETENTION_DAYS,
    revision: 0,
    updatedAt: '1970-01-01T00:00:00.000Z',
  }
  const dynamoDbClient = createDynamoDbClient()
  const store = new DynamoDbAiAssistanceStore(
    createDynamoDbDocumentClient(dynamoDbClient),
    tableName ?? 'mukuroji-workspace-search-local',
    auditTableName ?? 'mukuroji-audit-events',
    workspaceAccessTableName,
    enterpriseIdentityTableName,
  )
  // A Bedrock-only deployment never reads provider keys, so it needs no cipher or KMS key.
  const providerCredentials = enabledExternalProviders.size === 0
    ? undefined
    : createAiProviderCredentialService({
        store,
        cipher: createAiProviderCredentialCipher(environment, config.production),
        enabledProviders: enabledExternalProviders,
        createAuditEvent: createAiProviderCredentialAuditEvent,
      })
  const bedrock = configuredDefaultModelId === undefined
    ? undefined
    : {
        region: environment.AI_ASSISTANCE_BEDROCK_REGION?.trim() || config.awsRegion,
        credentialProvider: fromNodeProviderChain(),
        ...(inputTokenPrice === undefined || outputTokenPrice === undefined
          ? {}
          : {
              pricingByModelId: {
                [configuredDefaultModelId]: {
                  inputPerMillionTokensUsd: inputTokenPrice,
                  outputPerMillionTokensUsd: outputTokenPrice,
                },
              },
            }),
      }
  const service = createAiAssistanceService({
    gateway: createGateway({
      ...(bedrock === undefined ? {} : { bedrock }),
      resolveApiKey: async (workspaceId, provider) =>
        await providerCredentials?.resolveApiKey(workspaceId, provider),
    }),
    resolveModelProvider: (modelId) =>
      findAiAssistanceExternalModel(modelId)?.provider ?? 'bedrock',
    isModelReady: async (workspaceId, modelId) => {
      const externalModel = findAiAssistanceExternalModel(modelId)
      if (externalModel === undefined) return true
      return await providerCredentials?.isConfigured(workspaceId, externalModel.provider) ?? false
    },
    store,
    defaultPolicy,
    deploymentAllowedModelIds: allowedModelIds,
    promptVersion: AI_ASSISTANCE_PROMPT_VERSION,
    policyAudit: createAiAssistancePolicyAudit(auditEvents, store),
    observability: createAiAssistanceEmfObservability(
      config.applicationCommitSha === undefined
        ? {}
        : { applicationCommitSha: config.applicationCommitSha },
    ),
    workspaceGenerationLimitPerMinute,
    memberGenerationLimitPerMinute,
    workspaceTokenLimitPerMinute,
    memberTokenLimitPerMinute,
    worstCaseTokensPerGeneration,
    ...(runtimeControl === undefined
      ? {}
      : {
          isDeploymentAiAssistanceEnabled: async () =>
            runtimeControlAllowsAiAssistance(await getSafeRuntimeControlSnapshot(runtimeControl)),
        }),
  })
  return {
    service,
    ...(providerCredentials === undefined ? {} : { providerCredentials }),
    availableModels,
  }
}

/**
 * Selects the provider key cipher: KMS envelope in production, a fixed local key otherwise.
 *
 * @param environment - Runtime environment.
 * @param production - Whether the runtime is production.
 * @returns Context-bound cipher.
 * @throws TypeError when production lacks the KMS key ID.
 */
function createAiProviderCredentialCipher(
  environment: Readonly<Record<string, string | undefined>>,
  production: boolean,
): AiProviderCredentialCipher {
  const keyId = environment.AI_ASSISTANCE_PROVIDER_CREDENTIAL_KMS_KEY_ID?.trim()
  if (keyId) return createKmsAiProviderCredentialCipher(keyId)
  if (production) {
    throw new TypeError(
      'AI_ASSISTANCE_PROVIDER_CREDENTIAL_KMS_KEY_ID must be set when external AI providers are enabled.',
    )
  }
  const localKey = environment.AI_ASSISTANCE_PROVIDER_CREDENTIAL_LOCAL_KEY?.trim()
  return createLocalAiProviderCredentialCipher(
    localKey ? Buffer.from(localKey, 'base64') : LOCAL_DEVELOPMENT_PROVIDER_CREDENTIAL_KEY,
  )
}

/**
 * Publicly known fallback key for local development without KMS.
 *
 * It is stable so keys saved to a persistent local table still decrypt after a
 * restart; production never reaches it because production requires KMS.
 */
const LOCAL_DEVELOPMENT_PROVIDER_CREDENTIAL_KEY = createHash('sha256')
  .update('mukuroji-local-development-ai-provider-credential-key')
  .digest()

/**
 * Builds the key-free audit event for one provider key change.
 *
 * @param input - Actor, provider, action, and revisions.
 * @returns Audit event that records only the provider, revision, and whether a key exists.
 */
function createAiProviderCredentialAuditEvent(
  input: AiProviderCredentialAuditInput,
): AuditEventV1 {
  const route = '/api/ai-assistance/provider-credentials/:provider'
  const method = input.action === 'deleted' ? 'DELETE' : 'PUT'
  const context = createMutationAuditContext({
    workspaceId: input.actor.workspaceId,
    actor: { id: input.actor.actorId, kind: input.actor.auditActorKind },
    idempotencyKey:
      `ai-assistance-provider-credential:${input.actor.workspaceId}:${input.provider}:${input.revision}`,
    request: {
      method,
      path: `/api/ai-assistance/provider-credentials/${input.provider}`,
      body: { expectedRevision: input.previousRevision, revision: input.revision },
    },
    source: { kind: 'api', method, route },
    occurredAt: input.occurredAt,
  })
  return createAuditEvent({
    context,
    eventType: 'ai-assistance.provider-credential.updated',
    entity: { type: 'workspace', id: input.actor.workspaceId },
    target: { type: 'workspace', id: input.actor.workspaceId },
    action: input.action,
    before: { provider: input.provider, configured: input.action !== 'created', revision: input.previousRevision },
    after: { provider: input.provider, configured: input.action !== 'deleted', revision: input.revision },
    summary: 'AI provider API key was changed.',
    metadata: {
      provider: input.provider,
      previousRevision: input.previousRevision,
      revision: input.revision,
    },
    expiresAt: calculateAuditExpiresAt(input.occurredAt, getConfiguredAuditRetentionDays()),
  })
}

/**
 * Creates the production AI assistance dependency bundle lazily.
 *
 * @param auditEvents - Existing audit event client used for policy-transition persistence.
 * @param runtimeControl - Runtime control whose AI switch pauses generation; always on when omitted.
 * @param createGateway - Provider gateway factory; omitted by workers, which never receive AI settings.
 * @returns AI assistance dependencies that defer provider configuration until use.
 */
export function createProductionAiAssistanceDependencies(
  auditEvents: AuditEventsClient,
  runtimeControl?: RuntimeControlProvider,
  createGateway?: ProductionAiModelGatewayFactory,
): AiAssistanceDependencies {
  let runtime: ProductionAiAssistanceRuntime | undefined
  /** Resolves the runtime once for this dependency graph. */
  const resolveRuntime = () => {
    runtime ??= createProductionAiAssistanceRuntime(auditEvents, runtimeControl, createGateway)
    return runtime
  }
  return {
    aiAssistanceService: createLazyAiAssistanceService(() => resolveRuntime().service),
    aiProviderCredentialService: createLazyAiProviderCredentialService(
      () => resolveRuntime().providerCredentials,
    ),
    getAiAssistanceAvailableModels: () => resolveRuntime().availableModels,
  }
}

/**
 * Creates a provider key service proxy that resolves the runtime on first use.
 *
 * @param resolve - Returns the configured service, or undefined when AI is disabled.
 * @returns Service that rejects every call while AI is disabled.
 */
function createLazyAiProviderCredentialService(
  resolve: () => AiProviderCredentialService | undefined,
): AiProviderCredentialService {
  /** Returns the configured service or throws the stable disabled error. */
  function require(): AiProviderCredentialService {
    const service = resolve()
    if (service !== undefined) return service
    throw new AiAssistanceError(
      'authorization',
      'AiAssistanceDisabled',
      'AI assistance is not configured for this deployment.',
    )
  }
  return {
    list: async (actor) => {
      const service = resolve()
      if (service !== undefined) return await service.list(actor)
      if (!actor.canManagePolicy) return require().list(actor)
      // A Bedrock-only or AI-disabled deployment reports every provider as off so the
      // settings screen can hide the key section instead of showing a load error.
      return {
        schemaVersion: AI_ASSISTANCE_SCHEMA_VERSION,
        providers: AI_ASSISTANCE_EXTERNAL_PROVIDERS.map((provider) => ({
          provider,
          deploymentEnabled: false,
          configured: false,
          revision: 0,
        })),
      }
    },
    put: async (actor, provider, request, authorization) =>
      await require().put(actor, provider, request, authorization),
    delete: async (actor, provider, request, authorization) =>
      await require().delete(actor, provider, request, authorization),
    isConfigured: async (workspaceId, provider) =>
      await require().isConfigured(workspaceId, provider),
    resolveApiKey: async (workspaceId, provider) =>
      await require().resolveApiKey(workspaceId, provider),
  }
}

/**
 * Creates the Team Triage adapter with canonical Work Item lookup composition.
 *
 * New Work Item creation remains at the HTTP application boundary so its Work Item,
 * audit, source conversion, Triage revision, association, and receipt commit together.
 * Existing Work Item links are resolved after the route's live authorization checks. Duplicate
 * resolution additionally contributes a revision-guarded, de-identified Work Item context event
 * to the same transaction that terminalizes the Triage Entry.
 *
 * @param teamIssues - Canonical Work Item persistence used for strong reference reads.
 * @param validateAdmission - Live Project/member validation for source admission.
 * @returns A production DynamoDB-backed Triage client.
 */
function createTriageClient(
  teamIssues: TeamIssuesClient,
  validateAdmission: TriageAdmissionValidator,
  validateConfigurationReferences: TriageConfigurationReferenceValidator,
  validateActionReferences: TriageActionReferenceValidator,
): DynamoDbTriageClient {
  return new DynamoDbTriageClient({
    validateAdmission,
    validateConfigurationReferences,
    validateActionReferences,
    readCanonicalWorkItem: async (workspaceId, teamId, workItemId) => {
      try {
        const detail = await teamIssues.getTeamIssueDetail(
          workspaceId,
          teamId,
          workItemId,
          { consistentIssueRead: true, includeEvents: false },
        )
        return {
          ...(detail.issue.assignedProjectId === undefined
            ? {}
            : { projectId: detail.issue.assignedProjectId }),
          ...(detail.issue.workItemTypeId === undefined
            ? {}
            : { workItemTypeId: detail.issue.workItemTypeId }),
        }
      } catch (error) {
        if (isTeamIssueNotFoundError(error)) return undefined
        throw error
      }
    },
    resolveWorkItemAction: async (workspaceId, entry, actor, action, now) => {
      if (action.action === 'accept' && action.mode === 'create') {
        throw new TriageError(
          409,
          'TriageWorkItemOrchestrationRequired',
          'New Work Item acceptance requires atomic API orchestration.',
        )
      }
      const workItemId = action.action === 'duplicate'
        ? action.canonicalWorkItemId
        : action.workItemId
      const detail = await teamIssues.getTeamIssueDetail(
        workspaceId,
        entry.teamId,
        workItemId,
        { consistentIssueRead: true, includeEvents: false },
      )
      let duplicateContext: TriageDuplicateContextTransactionContribution | undefined
      if (action.action === 'duplicate') {
        if (!teamIssues.createTriageDuplicateContextTransactionItems) {
          throw new TriageError(
            409,
            'TriageDuplicateContextOrchestrationRequired',
            'Duplicate resolution requires canonical Work Item context orchestration.',
          )
        }
        duplicateContext = teamIssues.createTriageDuplicateContextTransactionItems({
          directoryId: workspaceId,
          teamId: detail.issue.teamId,
          workItemId: detail.issue.id,
          expectedWorkItemRevision: detail.issue.revision,
          actorUserId: actor.id,
          entry,
          mergedAt: now,
        })
      }
      const environment = loadServerConfig().environment
      const workItemTableName = environment.WORK_ITEMS_TABLE_NAME ??
        'mukuroji-team-issues-local'
      return {
        canonicalWorkItem: {
          teamId: detail.issue.teamId,
          workItemId: detail.issue.id,
          ...(detail.issue.workItemTypeId
            ? { workItemTypeId: detail.issue.workItemTypeId }
            : {}),
          ...(detail.issue.assignedProjectId
            ? { projectId: detail.issue.assignedProjectId }
            : {}),
        },
        ...(action.action === 'duplicate'
          ? {
              mergeReceipt: {
                canonicalWorkItemId: detail.issue.id,
                mergedSourceCount: 1,
                mergedCommentCount: duplicateContext?.snapshot.commentMetadataCount ?? 0,
                mergedAttachmentCount:
                  duplicateContext?.snapshot.attachmentMetadataCount ?? 0,
                mergedWatcherCount: duplicateContext?.snapshot.watcherMetadataCount ?? 0,
                completedAt: now,
              },
              transactItems: duplicateContext?.transactItems,
            }
          : {}),
        ...(action.action === 'accept'
          ? {
              transactItems: [
                createWorkItemRevisionConditionCheck(
                  workItemTableName,
                  workspaceId,
                  detail.issue.teamId,
                  detail.issue.id,
                  detail.issue.revision,
                ),
              ],
            }
          : {}),
      }
    },
  })
}


/** Collects every configured owner and Project pair that can be selected together.
 *
 * @param input Replacement Team Triage configuration.
 * @returns Deduplicated candidate owner and Project references.
 */
function collectTriageConfigurationOwnerProjectReferences(
  input: UpdateTriageConfigurationInput,
): TriageOwnerProjectReference[] {
  const rotationsById = new Map(input.rotations.map((rotation) => [rotation.id, rotation]))
  const references: TriageOwnerProjectReference[] = []
  for (const rule of input.rules) {
    if (!rule.projectId) continue
    if (rule.owner.type === 'fixed') {
      references.push({ memberUserId: rule.owner.ownerUserId, projectId: rule.projectId })
      continue
    }
    if (rule.owner.type !== 'rotation') continue
    const rotation = rotationsById.get(rule.owner.rotationId)
    if (!rotation) continue
    for (const memberUserId of rotation.memberUserIds) {
      references.push({ memberUserId, projectId: rule.projectId })
    }
  }
  for (const policy of input.slaPolicies) {
    if (!policy.escalationOwnerUserId) continue
    for (const rule of input.rules) {
      if (!rule.projectId || !rule.sourceKinds.some((kind) => policy.sourceKinds.includes(kind))) {
        continue
      }
      references.push({
        memberUserId: policy.escalationOwnerUserId,
        projectId: rule.projectId,
      })
    }
  }
  return references
}

/** Creates commit-time guards for every directory and member referenced by settings. */
export function createTriageConfigurationReferenceValidator(
  projectDirectory: Pick<
    DynamoDbProjectDirectoryClient,
    'createActiveReferenceConditionChecks' | 'createProjectAccessConditionCheck'
  >,
  workspaceAccess: Pick<DynamoDbWorkspaceAccessClient, 'createActiveMemberConditionCheck'>,
): TriageConfigurationReferenceValidator {
  return async (workspaceId: string, teamId: string, input: UpdateTriageConfigurationInput) => {
    let directoryConditionChecks
    try {
      directoryConditionChecks = await projectDirectory.createActiveReferenceConditionChecks(
        workspaceId,
        teamId,
      )
      const projectIds = new Set(
        input.rules
          .map((rule) => rule.projectId)
          .filter((projectId): projectId is string => projectId !== undefined),
      )
      for (const projectId of projectIds) {
        const projectChecks = await projectDirectory.createActiveReferenceConditionChecks(
          workspaceId,
          teamId,
          projectId,
        )
        directoryConditionChecks.push(...projectChecks.slice(1))
      }
    } catch (error) {
      if (error instanceof ProjectDataError && error.code === 'TeamNotFound') {
        throw new TriageError(
          409,
          'TriageConfigurationTeamUnavailable',
          'The configured Triage Team is not active.',
          { cause: error },
        )
      }
      if (error instanceof ProjectDataError && error.code === 'ProjectNotFound') {
        throw new TriageError(
          409,
          'TriageConfigurationProjectUnavailable',
          'A configured Triage Project is not active in the target Team.',
          { cause: error },
        )
      }
      throw error
    }

    const memberUserIds = new Set<string>()
    for (const rule of input.rules) {
      if (rule.owner.type === 'fixed') {
        memberUserIds.add(normalizeProjectMemberKey(rule.owner.ownerUserId))
      }
    }
    for (const rotation of input.rotations) {
      for (const memberUserId of rotation.memberUserIds) {
        memberUserIds.add(normalizeProjectMemberKey(memberUserId))
      }
    }
    for (const policy of input.slaPolicies) {
      if (policy.escalationOwnerUserId) {
        memberUserIds.add(normalizeProjectMemberKey(policy.escalationOwnerUserId))
      }
    }
    const memberConditionChecks = await Promise.all([...memberUserIds].map(async (memberUserId) =>
      await workspaceAccess.createActiveMemberConditionCheck(
        workspaceId,
        memberUserId,
        TRIAGE_NON_GUEST_MEMBER_CONDITION_OPTIONS,
      )
    ))
    if (memberConditionChecks.some((conditionCheck) => conditionCheck === undefined)) {
      throw new TriageError(
        409,
        'TriageConfigurationOwnerUnavailable',
        'A configured Triage owner is not an active Workspace member.',
      )
    }
    const ownerProjectConditionChecks = await createTriageOwnerProjectConditionChecks(
      projectDirectory,
      workspaceId,
      collectTriageConfigurationOwnerProjectReferences(input),
      'TriageConfigurationOwnerProjectUnavailable',
      'A configured Triage owner cannot access a referenced Project.',
    )
    const transactItems = [
      ...directoryConditionChecks,
      ...memberConditionChecks.flatMap((conditionCheck) =>
        conditionCheck === undefined ? [] : [conditionCheck]
      ),
      ...ownerProjectConditionChecks,
    ]
    if (transactItems.length > 98) {
      throw new TriageError(
        400,
        'InvalidTriageConfiguration',
        'The Triage configuration references too many live directory records.',
      )
    }
    return { transactItems }
  }
}

/** Creates commit-time guards for one Triage action's Team, Project, and owner references. */
export function createTriageActionReferenceValidator(
  projectDirectory: Pick<DynamoDbProjectDirectoryClient, 'createActiveReferenceConditionChecks'> &
    Partial<Pick<DynamoDbProjectDirectoryClient, 'createProjectAccessConditionCheck'>>,
  workspaceAccess: Pick<DynamoDbWorkspaceAccessClient, 'createActiveMemberConditionCheck'>,
): TriageActionReferenceValidator {
  return async (
    workspaceId: string,
    teamId: string,
    entry: TriageEntry,
    action: Exclude<TriageActionInput, { action: 'accept' | 'duplicate' }>,
    actorId?: string,
  ) => {
    const projectId = action.action === 'assign'
      ? action.projectId === null
        ? undefined
        : action.projectId ?? entry.projectId
      : entry.projectId
    let directoryConditionChecks
    try {
      directoryConditionChecks = await projectDirectory.createActiveReferenceConditionChecks(
        workspaceId,
        teamId,
        projectId,
      )
    } catch (error) {
      if (error instanceof ProjectDataError && error.code === 'TeamNotFound') {
        throw new TriageError(409, 'TriageAssignmentTeamUnavailable', 'The target Team is not active.', { cause: error })
      }
      if (error instanceof ProjectDataError && error.code === 'ProjectNotFound') {
        throw new TriageError(409, 'TriageAssignmentProjectUnavailable', 'The target Project is not active.', { cause: error })
      }
      throw error
    }
    const accessConditionCheck = projectId && actorId && projectDirectory.createProjectAccessConditionCheck
      ? await projectDirectory.createProjectAccessConditionCheck(
          workspaceId,
          projectId,
          actorId,
          'member',
        )
      : undefined
    const memberConditionChecks = action.action !== 'assign' ||
      action.ownerUserId === null || action.ownerUserId === undefined
      ? []
      : [await workspaceAccess.createActiveMemberConditionCheck(
          workspaceId,
          normalizeProjectMemberKey(action.ownerUserId),
          TRIAGE_NON_GUEST_MEMBER_CONDITION_OPTIONS,
        )]
    if (memberConditionChecks.some((conditionCheck) => conditionCheck === undefined)) {
      throw new TriageError(
        409,
        'TriageAssignmentOwnerUnavailable',
        'The assigned owner is not an active Workspace member.',
      )
    }
    return {
      transactItems: [
        ...directoryConditionChecks,
        ...(accessConditionCheck ? [accessConditionCheck] : []),
        ...memberConditionChecks.flatMap((conditionCheck) =>
          conditionCheck === undefined ? [] : [conditionCheck]
        ),
      ],
    }
  }
}

/**
 * Creates the production Automation adapter bundle.
 *
 * @returns Automation dependencies backed by configured production adapters.
 */
export function createProductionAutomationDependencies(): AutomationDependencies {
  const automationRepository = createAutomationRepository()
  return {
    ruleTemplates: automationRepository,
    inboundWebhooks: automationRepository,
    recurringSchedules: automationRepository,
    executions: automationRepository,
    bulkOperations: automationRepository,
    automationInboundWebhookSecrets: createAutomationInboundWebhookSecretStore(),
  }
}

/**
 * Creates the production Developer Platform adapter bundle.
 *
 * @returns Developer Platform dependencies backed by configured production adapters.
 */
export function createProductionDeveloperPlatformDependencies(): DeveloperPlatformDependencies {
  const adapters = createDynamoDbDeveloperPlatformAdapters()
  return {
    ...adapters,
    publicWorkItems: createCanonicalPublicWorkItemService(),
    publicAgentRuns: createCanonicalPublicAgentRunService(),
    workItemImportExecutions: createDefaultWorkItemImportExecutionStore(),
    workItemImportSources: createDefaultWorkItemImportSourceStore(),
    workItemImportQueue: createDefaultWorkItemImportQueue(),
    queueWebhookDelivery: createProductionQueueWebhookDeliveryMessage(),
    slackIngest: createProductionSlackIngestDependencies(),
  }
}

/**
 * Creates production operational dependencies with live critical-table checks.
 *
 * @returns Operational dependencies backed by fail-closed DynamoDB readiness probes.
 */
export function createProductionOperationalDependencies(): OperationalDependencies {
  const config = loadServerConfig()
  const recordXrayAccess = createXrayApiAccessRecorder()
  return {
    ...(config.applicationCommitSha === undefined
      ? {}
      : { applicationCommitSha: config.applicationCommitSha }),
    recordRuntimeControl:
      createProductionRuntimeControlObservationRecorder(),
    readiness: createDynamoDbReadinessProbe(),
    recordAccess: recordXrayAccess
      ? (observation) => {
        recordApiAccess(observation)
        recordXrayAccess(observation)
      }
      : recordApiAccess,
    recordError: recordApiError,
    recordClientError,
    runtimeControl: createProductionRuntimeControlProvider('api'),
  }
}

/**
 * Creates deterministic operational dependencies for isolated server tests.
 *
 * @returns Operational dependencies that explicitly model an available test runtime.
 */
function createTestOperationalDependencies(): OperationalDependencies {
  return {
    recordRuntimeControl() {},
    readiness: {
      async check() {
        return {
          checks: [
            { name: 'test-runtime', ready: true },
          ],
          ready: true,
        }
      },
    },
    recordAccess() {},
    recordError() {},
    recordClientError() {},
    runtimeControl: createStaticRuntimeControlProvider('enabled'),
  }
}

/**
 * Creates permissive lifecycle enforcement for route tests unrelated to Workspace closure.
 *
 * @returns An isolated no-op enforcement port that never performs network I/O.
 */
function createTestTenantLifecycleEnforcement(): TenantLifecycleEnforcement {
  return {
    async assertActive() {},
  }
}

/**
 * Creates a Work Item import source port that validates production resources only when used.
 *
 * Connector workers do not process imports, so deferring this unrelated adapter prevents
 * connector startup from requiring the import bucket while retaining a complete dependency graph.
 *
 * @returns A lazily initialized Work Item import source store.
 */
function createLazyWorkItemImportSourceStore(): WorkItemImportSourceStore {
  let sourceStore: WorkItemImportSourceStore | undefined

  /** Resolves the production source store on first import operation. */
  function resolveSourceStore(): WorkItemImportSourceStore {
    sourceStore ??= createDefaultWorkItemImportSourceStore()
    return sourceStore
  }

  return {
    putImmutable(request) {
      return resolveSourceStore().putImmutable(request)
    },
    getVerified(locator, expected) {
      return resolveSourceStore().getVerified(locator, expected)
    },
    deleteVersion(locator, expected) {
      return resolveSourceStore().deleteVersion(locator, expected)
    },
  }
}

/**
 * Creates a Work Item import queue port that validates production resources only when used.
 *
 * @returns A lazily initialized Work Item import queue.
 */
function createLazyWorkItemImportQueue(): WorkItemImportQueue {
  let queue: WorkItemImportQueue | undefined

  /** Resolves the production import queue on first enqueue operation. */
  function resolveQueue(): WorkItemImportQueue {
    queue ??= createDefaultWorkItemImportQueue()
    return queue
  }

  return {
    enqueue(message) {
      return resolveQueue().enqueue(message)
    },
  }
}

/**
 * Creates the complete dependency context required by Connector synchronization workers.
 *
 * Unrelated Work Item import adapters remain lazy so the Connector Lambda requires only
 * Connector resources at startup.
 *
 * @returns A production dependency graph suitable for Connector worker invocations.
 */
export function createProductionConnectorAppDependencies(): AppDependencies {
  const adapters = createDynamoDbDeveloperPlatformAdapters()
  const timeTrackingService = createTimeTrackingService(
    createTimeTrackingIdempotencyPort(adapters.idempotency, adapters.transactions),
  )
  const workspace = createProductionWorkspaceDependencies()
  const operational = createProductionOperationalDependencies()
  return {
    operational,
    authentication: createProductionAuthenticationDependencies(),
    workspace,
    workItems: createProductionWorkItemDependencies(
      createFileTypeSettingsSource(workspace.tenantAdministration),
    ),
    automation: createProductionAutomationDependencies(),
    timeTracking: { timeTrackingService },
    capacityPlanning: createCapacityPlanningDependencies(timeTrackingService),
    aiAssistance: createProductionAiAssistanceDependencies(
      workspace.auditEvents,
      operational.runtimeControl,
    ),
    developerPlatform: {
      ...adapters,
      publicWorkItems: createCanonicalPublicWorkItemService(),
      publicAgentRuns: createCanonicalPublicAgentRunService(),
      workItemImportExecutions: createDefaultWorkItemImportExecutionStore(),
      workItemImportSources: createLazyWorkItemImportSourceStore(),
      workItemImportQueue: createLazyWorkItemImportQueue(),
      queueWebhookDelivery: createProductionQueueWebhookDeliveryMessage(),
      slackIngest: createProductionSlackIngestDependencies(),
    },
  }
}

/** Options for the production dependency graph. */
export interface ProductionAppDependencyOptions {
  /** Provider gateway factory; the API runtime passes it, workers leave it out. */
  readonly createAiModelGateway?: ProductionAiModelGatewayFactory
}

/**
 * Creates all production dependency bundles for one API application instance.
 *
 * @param options - Runtime-specific factories; workers that reuse the graph pass none.
 * @returns A nested, domain-owned dependency graph.
 */
export function createProductionAppDependencies(
  options: ProductionAppDependencyOptions = {},
): AppDependencies {
  const developerPlatform = createProductionDeveloperPlatformDependencies()
  const workspace = createProductionWorkspaceDependencies()
  const timeTrackingService = createTimeTrackingService(
    createTimeTrackingIdempotencyPort(
      developerPlatform.idempotency,
      developerPlatform.transactions,
    ),
    {
      // Only a missing profile means the defaults; any other read failure propagates.
      readCategories: async (workspaceId) =>
        (await workspace.tenantAdministration.getProfile(workspaceId))?.timeEntryCategories ??
          DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
      readWorkPhases: async (workspaceId) =>
        (await workspace.tenantAdministration.getProfile(workspaceId))?.workPhases ??
          DEFAULT_WORKSPACE_WORK_PHASE_SETTINGS,
      readInvestmentCategories: async (workspaceId) =>
        (await workspace.tenantAdministration.getProfile(workspaceId))?.investmentCategories ??
          DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
      // The check fails the assignment write when the profile changes before it commits (ADR 0116).
      readInvestmentCategoriesForWrite: async (workspaceId) => {
        const profile = await workspace.tenantAdministration.getProfile(workspaceId)
        return {
          settings: profile?.investmentCategories ?? DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
          conditionCheck: createTenantProfileRevisionConditionCheck(
            loadServerDynamoDbResourceConfig().tenantAdministrationTableName,
            workspaceId,
            profile?.revision,
          ),
        }
      },
      readTimeZone: async (workspaceId) =>
        (await workspace.tenantAdministration.getProfile(workspaceId))?.calendar?.timeZone ??
          DEFAULT_WORKSPACE_TIME_ZONE,
      readWeekStartDay: async (workspaceId) =>
        (await workspace.tenantAdministration.getProfile(workspaceId))?.calendar?.weekStartDay ??
          DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay,
    },
  )
  const operational = createProductionOperationalDependencies()
  return {
    operational,
    authentication: createProductionAuthenticationDependencies(),
    workspace,
    workItems: createProductionWorkItemDependencies(
      createFileTypeSettingsSource(workspace.tenantAdministration),
    ),
    automation: createProductionAutomationDependencies(),
    timeTracking: { timeTrackingService },
    capacityPlanning: createCapacityPlanningDependencies(timeTrackingService),
    aiAssistance: createProductionAiAssistanceDependencies(
      workspace.auditEvents,
      operational.runtimeControl,
      options.createAiModelGateway,
    ),
    developerPlatform,
  }
}

/**
 * Builds the provider gateway of the test dependency graph.
 *
 * Tests never call an AI provider, even when the shell exports AI settings for local use, and
 * this composition file must not link the provider SDKs that worker bundles leave out.
 *
 * @returns Gateway that rejects every generation.
 */
const createUnavailableTestAiModelGateway: ProductionAiModelGatewayFactory = () => ({
  generate: async () => {
    throw new Error('AI providers are not available in the test dependency graph.')
  },
})

/**
 * Creates an isolated dependency graph for server tests.
 *
 * @returns Test dependencies with in-memory Planning and Analytics adapters.
 */
export function createTestAppDependencies(): AppDependencies {
  const production = createProductionAppDependencies({
    createAiModelGateway: createUnavailableTestAiModelGateway,
  })
  const requestIntake = new Proxy(production.workItems.requestIntake, {
    get(target, property, receiver) {
      if (property === 'listCurrentPublishedFormVersions') {
        return async () => []
      }
      if (property === 'listSubmissions') {
        return async () => ({ submissions: [] })
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const automation: AutomationDependencies = {
    ...production.automation,
    ruleTemplates: new Proxy(production.automation.ruleTemplates, {
      get(target, property, receiver) {
        if (property === 'listRules') {
          return async () => []
        }
        if (property === 'getAutomationDefinitionRevision') {
          return async () => 0
        }
        return Reflect.get(target, property, receiver)
      },
    }),
    recurringSchedules: new Proxy(production.automation.recurringSchedules, {
      get(target, property, receiver) {
        if (property === 'listRecurringWorks') {
          return async () => []
        }
        return Reflect.get(target, property, receiver)
      },
    }),
    executions: new Proxy(production.automation.executions, {
      get(target, property, receiver) {
        if (property === 'listExecutions') {
          return async () => ({ executions: [] })
        }
        return Reflect.get(target, property, receiver)
      },
    }),
  }
  // Work Item creation reads the Workspace working calendar; tests without a tenant table read it
  // as never saved, which gives the default calendar.
  const tenantAdministration = new Proxy(production.workspace.tenantAdministration, {
    /**
     * Answers `getProfile` as never saved and forwards every other member.
     *
     * @param target - Production tenant administration client.
     * @param property - Member being read.
     * @param receiver - Proxy the member is read through.
     * @returns The member to use.
     */
    get(target, property, receiver) {
      if (property === 'getProfile') {
        return async () => undefined
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const timeTrackingService = new TimeTrackingService(new InMemoryTimeTrackingRepository())
  return {
    ...production,
    operational: createTestOperationalDependencies(),
    workspace: {
      ...production.workspace,
      tenantAdministration,
      // Tests have no synced list, so the bundled national holidays are used.
      nationalHolidays: { listDates: async () => listJapanesePublicHolidays().map((holiday) => holiday.date) },
      // Test authorization does not change during a request, so every fence holds; tests of a
      // revoked fence build their own store.
      workCalendars: new InMemoryWorkCalendarStore(() => true),
      customers: new InMemoryCustomerClient(),
      tenantLifecycleEnforcement: createTestTenantLifecycleEnforcement(),
    },
    workItems: {
      ...production.workItems,
      workItemConfigurations: createDefaultWorkItemConfigurationClient(),
      planning: new InMemoryPlanningClient(),
      updateFeedReadState: new InMemoryUpdateFeedReadStateStore(),
      savedUpdateFeeds: new InMemorySavedUpdateFeedsStore(),
      projectRaidLogs: new InMemoryProjectRaidLogStore(),
      projectDecisionLogs: new InMemoryProjectDecisionLogStore(),
      projectRetrospectives: new InMemoryProjectRetrospectiveStore(),
      projectExpenses: new InMemoryProjectExpenseStore(),
      calendarFeeds: new InMemoryCalendarFeedStore(),
      githubIntegration: createTestGitHubIntegrationDependencies(),
      projectStatusShares: new InMemoryProjectStatusShareStore(),
      weeklyReports: new InMemoryWeeklyReportStore(),
      projectWeeklyReportForms: new InMemoryProjectWeeklyReportFormStore(),
      scheduleBaselines: new InMemoryProjectScheduleBaselineStore(),
      workItemWebLinks: new InMemoryWorkItemWebLinkStore(),
      portfolioSnapshots: new InMemoryTeamPortfolioSnapshotStore(),
      cycleScheduleBaselines: new InMemoryCycleScheduleBaselineStore(),
      collections: new InMemoryCollectionsStore(),
      updateFeedDigest: new InMemoryUpdateFeedDigestStore(),
      inboxDigestSettings: new InMemoryUpdateFeedDigestStore(),
      focusState: new InMemoryFocusStateClient(),
      analytics: new InMemoryAnalyticsRepository(),
      agentRuns: new InMemoryAgentRunStore(),
      agentRunUsage: new InMemoryAgentRunUsageStore(),
      agentTelemetryAnalytics: disabledAgentTelemetryAnalyticsSink,
      agentRunArtifactStatuses: new InMemoryAgentRunArtifactStatusStore(),
      // Tests never reach a provider; a test that needs pull request states overrides this reader.
      pullRequestStatusReader: async () => ({ kind: 'unverified', reason: 'no-connector' }),
      pullRequestConnectorPresence: async () => false,
      requestIntake,
    },
    automation,
    developerPlatform: {
      ...production.developerPlatform,
      // Sign-in attempt limits count in this store, so tests need it without a DynamoDB table.
      rateLimits: createInMemoryDeveloperPlatformAdapters().rateLimits,
    },
    timeTracking: { timeTrackingService },
    capacityPlanning: createInMemoryCapacityPlanningDependencies(timeTrackingService),
    aiAssistance: production.aiAssistance,
  }
}

/**
 * Applies flat test overrides to their owning dependency bundles.
 *
 * @param dependencies - Existing nested dependency graph.
 * @param overrides - Domain port implementations to replace.
 * @returns A new dependency graph without mutating the input graph.
 */
export function overrideAppDependencies(
  dependencies: AppDependencies,
  overrides: AppDependencyOverrides,
): AppDependencies {
  return {
    operational: {
      ...dependencies.operational,
      ...(overrides.applicationCommitSha
        ? { applicationCommitSha: overrides.applicationCommitSha }
        : {}),
      ...(overrides.recordRuntimeControl
        ? { recordRuntimeControl: overrides.recordRuntimeControl }
        : {}),
      ...(overrides.readiness ? { readiness: overrides.readiness } : {}),
      ...(overrides.recordAccess
        ? { recordAccess: overrides.recordAccess }
        : {}),
      ...(overrides.recordError ? { recordError: overrides.recordError } : {}),
      ...(overrides.recordClientError ? { recordClientError: overrides.recordClientError } : {}),
      ...(overrides.runtimeControl
        ? { runtimeControl: overrides.runtimeControl }
        : {}),
    },
    authentication: {
      ...dependencies.authentication,
      ...(overrides.cognito ? { cognito: overrides.cognito } : {}),
    },
    workspace: {
      ...dependencies.workspace,
      ...(overrides.customers ? { customers: overrides.customers } : {}),
      ...(overrides.projectDirectory
        ? { projectDirectory: overrides.projectDirectory }
        : {}),
      ...(overrides.auditEvents ? { auditEvents: overrides.auditEvents } : {}),
      ...(overrides.auditExports ? { auditExports: overrides.auditExports } : {}),
      ...(overrides.workspaceAccess
        ? { workspaceAccess: overrides.workspaceAccess }
        : {}),
      ...(overrides.enterpriseIdentity
        ? {
            enterpriseIdentity: createEnterpriseIdentityCapabilities(
              overrides.enterpriseIdentity,
            ),
          }
        : {}),
      ...(overrides.enterpriseSessionActivity
        ? { enterpriseSessionActivity: overrides.enterpriseSessionActivity }
        : {}),
      ...(overrides.enterpriseIdentityProviderConnectionTester
        ? {
            enterpriseIdentityProviderConnectionTester:
              overrides.enterpriseIdentityProviderConnectionTester,
          }
        : {}),
      ...(overrides.tenantAdministration
        ? { tenantAdministration: overrides.tenantAdministration }
        : {}),
      ...(overrides.tenantExportDownload
        ? { tenantExportDownload: overrides.tenantExportDownload }
        : {}),
      ...(overrides.tenantLifecycleEnforcement
        ? {
            tenantLifecycleEnforcement:
              overrides.tenantLifecycleEnforcement,
          }
        : overrides.tenantAdministration
          ? { tenantLifecycleEnforcement: overrides.tenantAdministration }
          : {}),
    },
    workItems: {
      ...dependencies.workItems,
      ...(overrides.teamIssues ? { teamIssues: overrides.teamIssues } : {}),
      ...(overrides.realtimeTickets
        ? { realtimeTickets: overrides.realtimeTickets }
        : {}),
      ...(overrides.collaboration ? { collaboration: overrides.collaboration } : {}),
      ...(overrides.fileProofing ? { fileProofing: overrides.fileProofing } : {}),
      ...(overrides.notifications ? { notifications: overrides.notifications } : {}),
      ...(overrides.channelDestinations ? { channelDestinations: overrides.channelDestinations } : {}),
      ...(overrides.notificationDestinationSecrets
        ? { notificationDestinationSecrets: overrides.notificationDestinationSecrets }
        : {}),
      ...(overrides.notificationDestinationTestSender
        ? { notificationDestinationTestSender: overrides.notificationDestinationTestSender }
        : {}),
      ...(overrides.agentRuns ? { agentRuns: overrides.agentRuns } : {}),
      ...(overrides.agentRunUsage ? { agentRunUsage: overrides.agentRunUsage } : {}),
      ...(overrides.agentTelemetryAnalytics ? { agentTelemetryAnalytics: overrides.agentTelemetryAnalytics } : {}),
      ...(overrides.agentRunArtifactStatuses ? { agentRunArtifactStatuses: overrides.agentRunArtifactStatuses } : {}),
      ...(overrides.pullRequestStatusReader ? { pullRequestStatusReader: overrides.pullRequestStatusReader } : {}),
      ...(overrides.pullRequestConnectorPresence
        ? { pullRequestConnectorPresence: overrides.pullRequestConnectorPresence }
        : {}),
      ...(overrides.focusState ? { focusState: overrides.focusState } : {}),
      ...(overrides.workspaceSearch
        ? { workspaceSearch: overrides.workspaceSearch }
        : {}),
      ...(overrides.documents ? { documents: overrides.documents } : {}),
      ...(overrides.workspaceSearchProjectionEnabled === undefined
        ? {}
        : {
            workspaceSearchProjectionEnabled:
              overrides.workspaceSearchProjectionEnabled,
          }),
      ...(overrides.workItemConfigurations
        ? { workItemConfigurations: overrides.workItemConfigurations }
        : {}),
      ...(overrides.planning ? { planning: overrides.planning } : {}),
      ...(overrides.updateFeedReadState ? { updateFeedReadState: overrides.updateFeedReadState } : {}),
      ...(overrides.savedUpdateFeeds ? { savedUpdateFeeds: overrides.savedUpdateFeeds } : {}),
      ...(overrides.projectRaidLogs ? { projectRaidLogs: overrides.projectRaidLogs } : {}),
      ...(overrides.projectDecisionLogs ? { projectDecisionLogs: overrides.projectDecisionLogs } : {}),
      ...(overrides.projectRetrospectives ? { projectRetrospectives: overrides.projectRetrospectives } : {}),
      ...(overrides.projectExpenses ? { projectExpenses: overrides.projectExpenses } : {}),
      ...(overrides.calendarFeeds ? { calendarFeeds: overrides.calendarFeeds } : {}),
      ...(overrides.githubIntegration ? { githubIntegration: overrides.githubIntegration } : {}),
      ...(overrides.projectStatusShares ? { projectStatusShares: overrides.projectStatusShares } : {}),
      ...(overrides.weeklyReports ? { weeklyReports: overrides.weeklyReports } : {}),
      ...(overrides.projectWeeklyReportForms ? { projectWeeklyReportForms: overrides.projectWeeklyReportForms } : {}),
      ...(overrides.scheduleBaselines ? { scheduleBaselines: overrides.scheduleBaselines } : {}),
      ...(overrides.workItemWebLinks ? { workItemWebLinks: overrides.workItemWebLinks } : {}),
      ...(overrides.portfolioSnapshots ? { portfolioSnapshots: overrides.portfolioSnapshots } : {}),
      ...(overrides.cycleScheduleBaselines ? { cycleScheduleBaselines: overrides.cycleScheduleBaselines } : {}),
      ...(overrides.collections ? { collections: overrides.collections } : {}),
      ...(overrides.updateFeedDigest ? { updateFeedDigest: overrides.updateFeedDigest } : {}),
      ...(overrides.inboxDigestSettings ? { inboxDigestSettings: overrides.inboxDigestSettings } : {}),
      ...(overrides.requestIntake ? { requestIntake: overrides.requestIntake } : {}),
      ...(overrides.triage ? { triage: overrides.triage } : {}),
      ...(overrides.analytics ? { analytics: overrides.analytics } : {}),
    },
    automation: {
      ...dependencies.automation,
      ...(overrides.ruleTemplates ? { ruleTemplates: overrides.ruleTemplates } : {}),
      ...(overrides.inboundWebhooks ? { inboundWebhooks: overrides.inboundWebhooks } : {}),
      ...(overrides.recurringSchedules
        ? { recurringSchedules: overrides.recurringSchedules }
        : {}),
      ...(overrides.executions ? { executions: overrides.executions } : {}),
      ...(overrides.bulkOperations ? { bulkOperations: overrides.bulkOperations } : {}),
      ...(overrides.automationInboundWebhookSecrets
        ? {
            automationInboundWebhookSecrets:
              overrides.automationInboundWebhookSecrets,
          }
        : {}),
    },
    timeTracking: {
      ...dependencies.timeTracking,
      ...(overrides.timeTrackingService ? { timeTrackingService: overrides.timeTrackingService } : {}),
    },
    capacityPlanning: {
      ...dependencies.capacityPlanning,
      ...(overrides.capacityPlanningService
        ? { capacityPlanningService: overrides.capacityPlanningService }
        : {}),
    },
    aiAssistance: {
      ...dependencies.aiAssistance,
      ...(overrides.aiAssistanceService
        ? { aiAssistanceService: overrides.aiAssistanceService }
        : {}),
    },
    developerPlatform: {
      ...dependencies.developerPlatform,
      ...(overrides.apiKeys ? { apiKeys: overrides.apiKeys } : {}),
      ...(overrides.oauthCredentials
        ? { oauthCredentials: overrides.oauthCredentials }
        : {}),
      ...(overrides.webhookSubscriptions
        ? { webhookSubscriptions: overrides.webhookSubscriptions }
        : {}),
      ...(overrides.webhookDeliveries
        ? { webhookDeliveries: overrides.webhookDeliveries }
        : {}),
      ...(overrides.connectors ? { connectors: overrides.connectors } : {}),
      ...(overrides.externalLinks ? { externalLinks: overrides.externalLinks } : {}),
      ...(overrides.imports ? { imports: overrides.imports } : {}),
      ...(overrides.idempotency ? { idempotency: overrides.idempotency } : {}),
      ...(overrides.rateLimits ? { rateLimits: overrides.rateLimits } : {}),
      ...(overrides.transactions ? { transactions: overrides.transactions } : {}),
      ...(overrides.slackIngest ? { slackIngest: overrides.slackIngest } : {}),
      ...(overrides.publicWorkItems
        ? { publicWorkItems: overrides.publicWorkItems }
        : {}),
      ...(overrides.publicAgentRuns
        ? { publicAgentRuns: overrides.publicAgentRuns }
        : {}),
      ...(overrides.workItemImportExecutions
        ? { workItemImportExecutions: overrides.workItemImportExecutions }
        : {}),
      ...(overrides.workItemImportSources
        ? { workItemImportSources: overrides.workItemImportSources }
        : {}),
      ...(overrides.workItemImportQueue
        ? { workItemImportQueue: overrides.workItemImportQueue }
        : {}),
      ...(overrides.queueWebhookDelivery
        ? { queueWebhookDelivery: overrides.queueWebhookDelivery }
        : {}),
    },
  }
}
