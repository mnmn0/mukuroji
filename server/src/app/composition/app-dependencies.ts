import type {
  AiAssistanceAvailableModel,
  EnterpriseIdentityProvider,
  TriageEntry,
} from '@mukuroji/contracts'
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import type { AnalyticsRepository } from '../../modules/analytics/analytics'
import type {
  AuditEventPage,
  AuditEventQuery,
  AuditEventV1,
} from '../../modules/audit/audit'
import type { CognitoClient } from '../../modules/authentication'
import type { CustomerClient } from '../../modules/customers'
import type {
  AiAssistanceService,
  AiProviderCredentialService,
} from '../../modules/ai-assistance'
import type {
  AutomationBulkOperationPort,
  AutomationExecutionServicePort,
  AutomationInboundWebhookPort,
  AutomationInboundWebhookSecretStore,
  AutomationRecurringSchedulePort,
  AutomationRuleTemplatePort,
} from '../../modules/automation'
import type { CollaborationClient } from '../../modules/collaboration/collaboration'
import type {
  ApiKeyPort,
  ConnectorPort,
  ExternalLinkPort,
  IdempotencyPort,
  ImportPort,
  OAuthCredentialPort,
  RateLimitPort,
  WebhookDeliveryPort,
  WebhookSubscriptionPort,
} from '../../modules/developer-platform/application/ports'
import type { DeveloperPlatformTransactionPort } from '../../modules/developer-platform/adapter-out/dynamodb/developer-platform-transaction-port'
import type {
  PublicAgentRunService,
  PublicApiDependencies,
  PublicWorkItemService,
} from '../../modules/developer-platform/public-api'
import type { ProjectDirectoryClient } from '../../modules/directory'
import type { DocumentClient } from '../../modules/documents'
import type {
  EnterpriseIdentityCapabilities,
  EnterpriseIdentityApplicationCapability,
} from '../../modules/enterprise-identity'
import type { EnterpriseSessionActivityClient } from '../../modules/enterprise-identity/enterprise-session-activity'
import type { FileProofingClient } from '../../modules/files/file-proofing'
import type { FocusStateClient } from '../../modules/focus'
import type { PushSubscriptionStore } from '../../modules/notifications/application/push-subscriptions'
import type { TeamReminderSettingsStore } from '../../modules/notifications/application/ports/reminder-settings-reader'
import type { ChannelDestinationStore, RetiredChannelSecretStore } from '../../modules/notifications/application/ports/channel-posts'
import type {
  NotificationDestinationSecrets,
  NotificationDestinationTestSender,
} from '../../modules/notifications/application/notification-destinations'
import type {
  AgentRunArtifactStatusStore,
  AgentRunStore,
  AgentRunUsageStore,
  AgentTelemetryAnalyticsSink,
  PullRequestConnectorPresence,
  PullRequestStatusReader,
} from '../../modules/agent-runs'
import type { NotificationClient } from '../../modules/notifications/notifications'
import type { PlanningClient } from '../../modules/planning/planning'
import type { CycleScheduleBaselineStore } from '../../modules/planning'
import type { CollectionsPersistence } from '../../modules/collections'
import type { SavedUpdateFeedsPersistence, UpdateFeedReadStatePersistence, UpdateFeedDigestPersistence } from '../../modules/update-feed'
import type { CalendarTimeOffRefresher, CapacityPlanningService, GoogleCalendarConnectionService, MemberTimeOffService } from '../../modules/capacity-planning'
import type { RealtimeTicketsClient } from '../../modules/realtime/realtime-ticket'
import type { RequestIntakeClient } from '../../modules/request-intake/request-intake'
import type { TriageClient } from '../../modules/triage'
import type { ProjectScheduleBaselineStore, TeamIssuesClient, WorkItemWebLinkStore } from '../../modules/work-items'
import type { TeamPortfolioSnapshotStore } from '../../modules/portfolio-dashboard'
import type { ProjectRaidLogStore } from '../../modules/project-raid-log'
import type { ProjectDecisionLogStore } from '../../modules/project-decision-log'
import type { ProjectRetrospectiveStore } from '../../modules/project-retrospective'
import type { ProjectWeeklyReportFormStore } from '../../modules/project-weekly-report-forms'
import type { ProjectExpenseStore } from '../../modules/project-budget'
import type { CalendarFeedStore } from '../../modules/calendar-feeds'
import type { SlackIngestDependencies } from './slack-ingest'
import type { MutationAuditContext } from '../../modules/audit'
import type { ProjectStatusShareStore } from '../../modules/project-status-shares'
import type { WeeklyReportStore } from '../../modules/weekly-reports'
import type { WorkItemConfigurationClient } from '../../modules/work-items/work-item-configuration'
import type {
  WorkItemImportExecutionStore,
  WorkItemImportQueue,
  WorkItemImportSourceStore,
} from '../../modules/work-items/work-item-import'
import type { WorkspaceAccessClient } from '../../modules/workspace-access/workspace-access'
import type { WorkspaceSearchClient } from '../../modules/workspace-search/workspace-search'
import type {
  JapanesePublicHolidayDates,
  WorkCalendarStore,
  TenantAdministrationClient,
  TenantLifecycleEnforcement,
  TenantExportDownloadPort,
} from '../../modules/tenant-administration'
import type { TimeTrackingService } from '../../modules/time-tracking'
import type {
  ApiAccessObservation,
  ApiErrorObservation,
  ClientErrorObservation,
} from '../../infrastructure/observability/api-observability'
import type { ReadinessProbe } from '../../infrastructure/observability/readiness'
import type {
  RuntimeControlObservationRecorder,
} from '../../infrastructure/observability/runtime-control-observability'
import type {
  RuntimeControlProvider,
} from '../../infrastructure/runtime/runtime-control'
import type { AuditExportService } from '../../modules/audit/audit-export'
import type { GitHubIntegrationDependencies } from './github-integration'

/** DynamoDB transaction item shared only by adapters assembled at the API composition boundary. */
type AutomationCompositionTransactionItem =
  NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Append-only audit persistence required by Workspace routes. */
export type AuditEventsClient = {
  /** Appends an immutable event when the adapter supports direct writes. */
  putEvent?(event: AuditEventV1): Promise<void>
  /**
   * Reads an event by its deterministic identifier.
   *
   * @param workspaceId - Workspace identifier.
   * @param eventId - Audit event identifier.
   * @returns The event when it exists.
   */
  getEvent(workspaceId: string, eventId: string): Promise<AuditEventV1 | undefined>
  /**
   * Queries a page of audit events.
   *
   * @param input - Audit query filters and pagination state.
   * @returns One page of matching audit events.
   */
  query(input: AuditEventQuery): Promise<AuditEventPage>
}

/** Function that validates Enterprise Identity provider metadata and connectivity. */
export type EnterpriseIdentityProviderConnectionTester = (
  provider: EnterpriseIdentityProvider,
) => Promise<EnterpriseIdentityProvider>

/** Dependencies required by authentication routes. */
export interface AuthenticationDependencies {
  /** Provides Cognito authentication and directory operations. */
  cognito: CognitoClient
}

/** Dependencies required by Workspace and Enterprise Identity routes. */
export interface WorkspaceDependencies {
  /** Provides Customer, Contact, and Customer Request persistence. */
  customers: CustomerClient
  /** Provides Team, Project, and member directory persistence. */
  projectDirectory: ProjectDirectoryClient
  /** Provides append-only audit persistence. */
  auditEvents: AuditEventsClient
  /** Runs asynchronous audit exports when the export bucket and queue are deployed. */
  auditExports?: AuditExportService
  /** Provides Workspace membership persistence. */
  workspaceAccess: WorkspaceAccessClient
  /** Provides capability-scoped Enterprise Identity application ports. */
  enterpriseIdentity: EnterpriseIdentityCapabilities
  /** Provides Enterprise session assurance persistence. */
  enterpriseSessionActivity: EnterpriseSessionActivityClient
  /** Validates Enterprise Identity provider metadata and connectivity. */
  enterpriseIdentityProviderConnectionTester: EnterpriseIdentityProviderConnectionTester
  /** Provides tenant profile, governance, and lifecycle state. */
  tenantAdministration: TenantAdministrationClient
  /** Lists the Japanese national holiday dates new Work Items use. */
  nationalHolidays: JapanesePublicHolidayDates
  /** Keeps Team and Project calendars (ADR 0058). */
  workCalendars: WorkCalendarStore
  /** Provides authorized access to completed tenant export artifacts. */
  tenantExportDownload: TenantExportDownloadPort
  /** Enforces tenant lifecycle state at authenticated route boundaries. */
  tenantLifecycleEnforcement: TenantLifecycleEnforcement
}

/** Triage application surface reserved for trusted cross-domain transaction composition. */
export interface TriageCompositionClient extends TriageClient {
  /** Strongly reads the canonical entry used only to construct a guarded transaction.
   *
   * @param workspaceId - Owning Workspace identifier.
   * @param teamId - Expected Team identifier.
   * @param entryId - Target Triage Entry identifier.
   * @returns The unprojected canonical entry. Callers must never return it directly.
   */
  getEntryForMutation(
    workspaceId: string,
    teamId: string,
    entryId: string,
  ): Promise<TriageEntry>
}

/** Dependencies required by Work Item and collaboration routes. */
export interface WorkItemDependencies {
  /** Provides Team Work Item persistence. */
  teamIssues: TeamIssuesClient
  /** Provides realtime ticket persistence. */
  realtimeTickets: RealtimeTicketsClient
  /** Provides Work Item collaboration persistence. */
  collaboration: CollaborationClient
  /** Provides file proofing persistence and object access. */
  fileProofing: FileProofingClient
  /** Provides notification persistence. */
  notifications: NotificationClient
  /** Provides Web Push device subscription persistence. */
  pushSubscriptions: PushSubscriptionStore
  /** Provides Team notification reminder settings persistence. */
  teamReminderSettings: TeamReminderSettingsStore
  /** Provides Team and Project chat channel destination settings persistence. */
  channelDestinations: ChannelDestinationStore & Pick<RetiredChannelSecretStore, 'forgetRetiredSecret'>
  /** Keeps Slack webhook URLs of personal and channel destinations in Secrets Manager. */
  notificationDestinationSecrets: NotificationDestinationSecrets
  /** Sends the fixed test message to a registered Slack webhook. */
  notificationDestinationTestSender: NotificationDestinationTestSender
  /** Provides Agent Run, claim, and Team Agent settings persistence. */
  agentRuns: AgentRunStore
  /** Provides agent telemetry usage persistence, attributed to Agent Runs when read. */
  agentRunUsage: AgentRunUsageStore
  /** Writes allowlisted agent telemetry, run snapshots, and Work Item values to the S3 analytics store (ADR 0118). */
  agentTelemetryAnalytics: AgentTelemetryAnalyticsSink
  /** Provides the stored verification of pull requests reported by Agent Runs (ADR 0103). */
  agentRunArtifactStatuses: AgentRunArtifactStatusStore
  /** Reads a reported pull request through the Workspace's connectors (ADR 0103, ADR 0146). */
  pullRequestStatusReader: PullRequestStatusReader
  /** Tells whether the Workspace still has a connector that reads pull requests (ADR 0146). */
  pullRequestConnectorPresence: PullRequestConnectorPresence
  /** Provides Focus policy and recipient snooze persistence. */
  focusState: FocusStateClient
  /** Provides Workspace search persistence. */
  workspaceSearch: WorkspaceSearchClient
  /** Provides Document persistence. */
  documents: DocumentClient
  /** Enables synchronous Workspace search projection updates. */
  workspaceSearchProjectionEnabled: boolean
  /** Provides Work Item configuration persistence. */
  workItemConfigurations: WorkItemConfigurationClient
  /** Provides Planning persistence. */
  planning: PlanningClient
  /** Provides durable per-member, per-version feed read state. */
  updateFeedReadState: UpdateFeedReadStatePersistence
  /** Provides bounded member-owned saved feed definitions. */
  savedUpdateFeeds: SavedUpdateFeedsPersistence
  /** Provides each Project's risk, issue, and change request log. */
  projectRaidLogs: ProjectRaidLogStore
  /** Provides each Project's decision log (ADR 0114). */
  projectDecisionLogs: ProjectDecisionLogStore
  /** Provides each Project's retrospective, read later as a precedent (ADR 0130). */
  projectRetrospectives: ProjectRetrospectiveStore
  /** Provides each Project's expenses other than people's time (ADR 0104). */
  projectExpenses: ProjectExpenseStore
  /** Provides members' signed calendar feeds and their token lookup rows. */
  calendarFeeds: CalendarFeedStore<MutationAuditContext, AutomationCompositionTransactionItem>
  /** Provides the GitHub App integration behind the pull request review inbox (ADR 0079). */
  githubIntegration: GitHubIntegrationDependencies
  /** Provides each Project's read-only status report share links. */
  projectStatusShares: ProjectStatusShareStore
  /** Provides members' saved and submitted weekly reports. */
  weeklyReports: WeeklyReportStore
  /** Provides each Project's weekly report questions and the Workspace templates (ADR 0131). */
  projectWeeklyReportForms: ProjectWeeklyReportFormStore
  /** Provides the latest schedule baseline of each Project. */
  scheduleBaselines: ProjectScheduleBaselineStore
  /** Provides the web links (URLs) attached to each Work Item. */
  workItemWebLinks: WorkItemWebLinkStore
  /** Provides each Team's monthly portfolio snapshots. */
  portfolioSnapshots: TeamPortfolioSnapshotStore
  /** Provides the named schedule baselines of each Cycle. */
  cycleScheduleBaselines: CycleScheduleBaselineStore
  /** Provides Workspace Collections that reference canonical Work Items. */
  collections: CollectionsPersistence
  /** Provides manual digest preferences and content-free generation receipts. */
  updateFeedDigest: UpdateFeedDigestPersistence
  /** Provides delivery opt-in metadata independently of manual previews. */
  inboxDigestSettings: UpdateFeedDigestPersistence
  /** Provides Request Intake persistence. */
  requestIntake: RequestIntakeClient
  /** Provides the Team Triage queue and replay-safe mutation surface. */
  triage: TriageCompositionClient
  /** Provides Analytics report and snapshot persistence. */
  analytics: AnalyticsRepository
}

/** Dependencies required by Automation routes. */
export interface AutomationDependencies {
  /** Provides Rule and Template application persistence. */
  ruleTemplates: AutomationRuleTemplatePort<AutomationCompositionTransactionItem>
  /** Provides inbound Webhook endpoint and replay persistence. */
  inboundWebhooks: AutomationInboundWebhookPort<AutomationCompositionTransactionItem>
  /** Provides recurring definition persistence. */
  recurringSchedules: AutomationRecurringSchedulePort
  /** Provides execution, lease, rate-limit, and receipt persistence. */
  executions: AutomationExecutionServicePort
  /** Provides durable Bulk operation checkpoints. */
  bulkOperations: AutomationBulkOperationPort
  /** Provides Automation inbound webhook secret persistence. */
  automationInboundWebhookSecrets: AutomationInboundWebhookSecretStore
}

/** Dependencies required by Developer Platform routes and workers. */
export interface DeveloperPlatformDependencies {
  /** Provides API key lifecycle and authentication. */
  apiKeys: ApiKeyPort
  /** Provides OAuth application and token credentials. */
  oauthCredentials: OAuthCredentialPort
  /** Provides Webhook subscription lifecycle. */
  webhookSubscriptions: WebhookSubscriptionPort
  /** Provides Webhook delivery persistence. */
  webhookDeliveries: WebhookDeliveryPort
  /** Provides connector installation and credential lifecycle. */
  connectors: ConnectorPort
  /** Provides external Work Item link lifecycle. */
  externalLinks: ExternalLinkPort
  /** Provides import job metadata lifecycle. */
  imports: ImportPort
  /** Provides idempotency reservation and replay. */
  idempotency: IdempotencyPort
  /** Provides credential-scoped rate limiting. */
  rateLimits: RateLimitPort
  /** Provides DynamoDB transaction contributions for cross-store Work Item mutations. */
  transactions: DeveloperPlatformTransactionPort
  /** Provides the canonical public Work Item use case. */
  publicWorkItems: PublicWorkItemService
  /** Provides the public Agent Run use case. */
  publicAgentRuns: PublicAgentRunService
  /** Provides durable Work Item import execution persistence. */
  workItemImportExecutions: WorkItemImportExecutionStore
  /** Provides durable Work Item import source persistence. */
  workItemImportSources: WorkItemImportSourceStore
  /** Provides the durable Work Item import queue. */
  workItemImportQueue: WorkItemImportQueue
  /** Enqueues Public API replays on the durable Webhook delivery queue. */
  queueWebhookDelivery: NonNullable<PublicApiDependencies['queueWebhookDelivery']>
  /** Provides the Slack channel ingest settings, rows, and worker queue (ADR 0113). */
  slackIngest: SlackIngestDependencies
}

/** Provides dependencies required by time-tracking routes. */
export interface TimeTrackingDependencies {
  /** Provides the application service for one API application instance. */
  timeTrackingService: TimeTrackingService
}

/** Dependencies required by capacity-planning routes. */
export interface CapacityPlanningDependencies {
  /** Provides the application service for workload and resource allocation. */
  capacityPlanningService: CapacityPlanningService
  /** Reads and changes the time off read from members' calendars. */
  memberTimeOffService: MemberTimeOffService
  /** Reads members' calendars into their time off. */
  calendarTimeOffRefresher: CalendarTimeOffRefresher
  /** Connects and disconnects members' own Google Calendars. */
  googleCalendarConnection: GoogleCalendarConnectionService
}

/** Dependencies required by permission-fenced AI assistance routes. */
export interface AiAssistanceDependencies {
  /** Provides policy, generation, review, and feedback application use cases. */
  aiAssistanceService: AiAssistanceService
  /** Manages Workspace API keys for external AI providers. */
  aiProviderCredentialService?: AiProviderCredentialService
  /** Reads the deployment models a Workspace policy may allow. */
  getAiAssistanceAvailableModels?(): readonly AiAssistanceAvailableModel[]
}

/** Operational dependencies required by system routes. */
export interface OperationalDependencies {
  /** Full Git commit SHA identifying this deployed API runtime, when configured. */
  readonly applicationCommitSha?: string
  /** Records bounded runtime-control decisions and metrics. */
  readonly recordRuntimeControl: RuntimeControlObservationRecorder
  /** Verifies the API's critical runtime dependencies. */
  readonly readiness: ReadinessProbe
  /** Provides the API-scoped runtime admission state. */
  readonly runtimeControl: RuntimeControlProvider
  /**
   * Emits one safe structured API completion record.
   *
   * @param observation - Redacted request completion metadata.
   */
  recordAccess(observation: ApiAccessObservation): void
  /**
   * Emits one safe structured unexpected-error record.
   *
   * @param observation - Redacted unexpected-error metadata.
   */
  recordError(observation: ApiErrorObservation): void
  /**
   * Emits one validated browser error report.
   *
   * @param observation - Validated report without client-identifying data.
   */
  recordClientError(observation: ClientErrorObservation): void
}

/** Domain dependency bundles bound to one HTTP application instance. */
export interface AppDependencies {
  /** Operational health and readiness dependencies. */
  operational: Readonly<OperationalDependencies>
  /** Authentication route dependencies. */
  authentication: Readonly<AuthenticationDependencies>
  /** Workspace and Enterprise Identity route dependencies. */
  workspace: Readonly<WorkspaceDependencies>
  /** Work Item and collaboration route dependencies. */
  workItems: Readonly<WorkItemDependencies>
  /** Automation route dependencies. */
  automation: Readonly<AutomationDependencies>
  /** Time tracking route dependencies. */
  timeTracking: Readonly<TimeTrackingDependencies>
  /** Capacity planning route dependencies. */
  capacityPlanning: Readonly<CapacityPlanningDependencies>
  /** AI assistance route dependencies. */
  aiAssistance: Readonly<AiAssistanceDependencies>
  /** Developer Platform route and worker dependencies. */
  developerPlatform: Readonly<DeveloperPlatformDependencies>
}

/**
 * Creates an immutable snapshot of an application's domain dependency bundles.
 *
 * Adapter instances remain stateful ports, while the bundle references themselves cannot be replaced.
 *
 * @param dependencies - Source dependency graph owned by an app or worker.
 * @returns A frozen top-level graph containing frozen copies of every domain bundle.
 */
export function freezeAppDependencies(
  dependencies: AppDependencies,
): Readonly<AppDependencies> {
  return Object.freeze({
    operational: Object.freeze({ ...dependencies.operational }),
    authentication: Object.freeze({ ...dependencies.authentication }),
    workspace: Object.freeze({ ...dependencies.workspace }),
    workItems: Object.freeze({ ...dependencies.workItems }),
    automation: Object.freeze({ ...dependencies.automation }),
    timeTracking: Object.freeze({ ...dependencies.timeTracking }),
    capacityPlanning: Object.freeze({ ...dependencies.capacityPlanning }),
    aiAssistance: Object.freeze({ ...dependencies.aiAssistance }),
    developerPlatform: Object.freeze({ ...dependencies.developerPlatform }),
  })
}

/** Flat dependency overrides accepted by test composition helpers. */
export type AppDependencyOverrides = Partial<
  AuthenticationDependencies &
  Omit<WorkspaceDependencies, 'enterpriseIdentity'> &
  WorkItemDependencies &
  AutomationDependencies &
  TimeTrackingDependencies &
  CapacityPlanningDependencies &
  AiAssistanceDependencies &
  DeveloperPlatformDependencies &
  OperationalDependencies
> & {
  /** Test-only aggregate client converted to capability-scoped ports at composition. */
  enterpriseIdentity?: EnterpriseIdentityApplicationCapability
}
