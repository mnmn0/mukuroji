import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * Inputs required to create the stack data stores.
 */
export interface DataStoreBuilderInput {
  /**
   * Secret JSON configuration persisted for connector runtimes. The connector runtime
   * secret is created only when the optional connectors module supplies it.
   */
  readonly connectorRuntimeConfiguration: cdk.CfnParameter | undefined;
  /** HMAC key for enterprise identity credentials, read by trusted workers. */
  readonly enterpriseIdentityTokenHashSecret: cdk.CfnParameter;
  /** Stable Workspace audit pseudonym key shared by every audit writer. */
  readonly workspaceAuditPseudonymKey: cdk.CfnParameter;
}

/**
 * Stateful resources shared by API, worker, storage, bootstrap, and output subsystems.
 */
export type DataStoreResources = {
  /** Canonical team-owned Work Item table. */
  readonly workItemsTable: dynamodb.Table;
  /** Work Item field and workflow configuration table. */
  readonly workItemConfigurationTable: dynamodb.Table;
  /** Automation rules, schedules, and execution state table. */
  readonly automationTable: dynamodb.Table;
  /** Planning domain state table. */
  readonly planningTable: dynamodb.Table;
  /** Capacity planning availability, request, and assignment state table. */
  readonly capacityPlanningTable: dynamodb.Table;
  /** Developer platform configuration and execution state table. */
  readonly developerPlatformTable: dynamodb.Table;
  /** Analytics definitions and scheduled delivery state table. */
  readonly analyticsTable: dynamodb.Table;
  /** Public request intake state table. */
  readonly requestIntakeTable: dynamodb.Table;
  /** Workspace-scoped Customer, Contact, Customer Request, and saved-view table. */
  readonly customersTable: dynamodb.Table;
  /**
   * Single envelope key for developer platform Webhook secrets, connector credentials,
   * and cursor state, plus the connector runtime secret. Every direct use is bound to
   * a `mukuroji:purpose` encryption context, and IAM grants are scoped per purpose.
   */
  readonly developerPlatformKey: kms.Key;
  /**
   * Secret containing connector provider runtime configuration, created only when
   * the optional connectors module is deployed.
   */
  readonly connectorRuntimeSecret: secretsmanager.Secret | undefined;
  /** Append-only Work Item event table. */
  readonly teamIssueEventsTable: dynamodb.Table;
  /** Workspace team, project, and membership directory table. */
  readonly projectDirectoryTable: dynamodb.Table;
  /** Immutable audit event outbox table. */
  readonly auditEventsTable: dynamodb.Table;
  /** Idempotency receipts for audit projection consumers. */
  readonly processedAuditEventsTable: dynamodb.Table;
  /** Workspace membership and invitation lifecycle table. */
  readonly workspaceAccessTable: dynamodb.Table;
  /** Enterprise identity configuration and maintenance table. */
  readonly enterpriseIdentityTable: dynamodb.Table;
  /** Tenant profile, entitlement, governance, and lifecycle table. */
  readonly tenantAdministrationTable: dynamodb.Table;
  /** Collaborative documents and whiteboards table. */
  readonly documentsTable: dynamodb.Table;
  /** HMAC secret for public document share tokens. */
  readonly documentPublicShareTokenSecret: secretsmanager.Secret;
  /**
   * Single retained Workspace audit pseudonym secret read by the API, tenant
   * lifecycle workers, and restore validation. Its value never rotates.
   */
  readonly workspaceAuditPseudonymSecret: secretsmanager.Secret;
  /**
   * Enterprise identity credential HMAC key for workers. Workers receive its
   * ARN, never the value, so the key stays out of their Lambda configuration.
   */
  readonly enterpriseIdentityTokenHashKeySecret: secretsmanager.Secret;
  /** Work Item collaboration records table. */
  readonly collaborationTable: dynamodb.Table;
  /** Workspace search documents, views, and preferences table. */
  readonly workspaceSearchTable: dynamodb.Table;
  /** Durable collaboration notification table. */
  readonly notificationsTable: dynamodb.Table;
  /** Web Push device subscriptions and exclusive endpoint ownership records. */
  readonly pushSubscriptionsTable: dynamodb.Table;
  /** Coding agent runs, per-Work Item claims, and Team Agent settings. */
  readonly agentRunsTable: dynamodb.Table;
  /** User and Team Focus queue preferences and snooze state. */
  readonly focusTable: dynamodb.Table;
  /** Realtime connection and one-time ticket table. */
  readonly realtimeSessionsTable: dynamodb.Table;
  /** File upload, proofing, and retention metadata table. */
  readonly fileProofingTable: dynamodb.Table;
};

/**
 * Creates all shared stateful stores directly in the stack scope.
 *
 * @param stack - Stack that directly owns every data resource.
 * @param input - Parameter values needed by encrypted data resources.
 * @returns Typed references consumed by the remaining stack subsystems.
 */
export function buildDataStores(
  stack: cdk.Stack,
  input: DataStoreBuilderInput,
): DataStoreResources {
  const workItemsTable = new dynamodb.Table(stack, 'WorkItemsTable', {
    partitionKey: { name: 'directoryTeamId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'issueId', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  workItemsTable.addGlobalSecondaryIndex({
    indexName: 'TeamIssueSortOrderIndex',
    partitionKey: { name: 'directoryTeamId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sortOrder', type: dynamodb.AttributeType.NUMBER },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  workItemsTable.addGlobalSecondaryIndex({
    indexName: 'TeamIssueUpdatedAtIndex',
    partitionKey: { name: 'directoryTeamId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'updatedAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  workItemsTable.addGlobalSecondaryIndex({
    indexName: 'AssignedProjectIssueIndex',
    partitionKey: { name: 'directoryProjectId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sortOrder', type: dynamodb.AttributeType.NUMBER },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  // Sparse: only open Work Items the notification schedule must evaluate carry the sort key, so
  // the hourly schedule reads due-soon, overdue, and started Work Items instead of the whole table.
  workItemsTable.addGlobalSecondaryIndex({
    indexName: 'WorkItemNotificationDueIndex',
    partitionKey: { name: 'notificationScheduleShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'notificationDueKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  // Sparse: only started, unarchived Work Items carry the partition key, so the Factory board reads
  // a Team's started Work Items without the Team's other Work Items (ADR 0098).
  workItemsTable.addGlobalSecondaryIndex({
    indexName: 'TeamStartedWorkItemIndex',
    partitionKey: { name: 'startedDirectoryTeamId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'updatedAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  // Sparse: only Work Items waiting for Customer completion preparation carry the sort key.
  workItemsTable.addGlobalSecondaryIndex({
    indexName: 'WorkItemCustomerCompletionPreparationIndex',
    partitionKey: { name: 'notificationScheduleShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'customerCompletionPreparationAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const workItemConfigurationTable = new dynamodb.Table(stack, 'WorkItemConfigurationTable', {
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAtEpochSeconds',
  });

  const automationTable = new dynamodb.Table(stack, 'AutomationTable', {
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  automationTable.addGlobalSecondaryIndex({
    indexName: 'ScheduleDueIndex',
    partitionKey: { name: 'scheduleShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'nextRunAtRecordKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  automationTable.addGlobalSecondaryIndex({
    indexName: 'RuleExecutionIndex',
    partitionKey: { name: 'ruleExecutionKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'startedAtExecutionId', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  automationTable.addGlobalSecondaryIndex({
    indexName: 'WorkspaceExecutionIndex',
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'startedAtExecutionId', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  const planningTable = new dynamodb.Table(stack, 'PlanningTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  planningTable.addGlobalSecondaryIndex({
    indexName: 'UpdateScheduleDueIndex',
    partitionKey: { name: 'updateScheduleShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'nextNotificationAtRecordKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });
  // Sparse: only members who opted into Inbox digests carry these attributes. The worker
  // rereads each row strongly, so the index projects keys only (ADR 0066).
  planningTable.addGlobalSecondaryIndex({
    indexName: 'InboxDigestDueIndex',
    partitionKey: { name: 'inboxDigestShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'inboxDigestDueAt', type: dynamodb.AttributeType.NUMBER },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const capacityPlanningTable = new dynamodb.Table(stack, 'CapacityPlanningTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const developerPlatformTable = new dynamodb.Table(stack, 'DeveloperPlatformTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const analyticsTable = new dynamodb.Table(stack, 'AnalyticsTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    // Only Work Item history rows carry this attribute. It is set to the same expiry as the
    // row's oldest audit event (ADR 0042). TTL deletes audit and history items separately, in no
    // fixed order, so readers also ignore expired entries until the row is gone.
    timeToLiveAttribute: 'historyExpiresAt',
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  analyticsTable.addGlobalSecondaryIndex({
    indexName: 'ScheduleDueIndex',
    partitionKey: { name: 'scheduleShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'nextDeliveryAtRecordKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  analyticsTable.addGlobalSecondaryIndex({
    indexName: 'TimeEntryTeamDateIndex',
    partitionKey: { name: 'teamId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'startAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  const requestIntakeTable = new dynamodb.Table(stack, 'RequestIntakeTable', {
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const customersTable = new dynamodb.Table(stack, 'CustomersTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  customersTable.addGlobalSecondaryIndex({
    indexName: 'CustomerRetentionIndex',
    partitionKey: { name: 'retentionPartition', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'retentionDueAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const customerDirectoryIndexes = [
    ['CustomerDirectoryNameIndex', 'customerDirectoryName'],
    ['CustomerDirectoryTierIndex', 'customerDirectoryTier'],
    ['CustomerDirectorySizeIndex', 'customerDirectorySize'],
    ['CustomerDirectoryStatusIndex', 'customerDirectoryStatus'],
    ['CustomerDirectoryHealthIndex', 'customerDirectoryHealth'],
    ['CustomerDirectoryBusinessValueIndex', 'customerDirectoryBusinessValue'],
    ['CustomerDirectoryRequestCountIndex', 'customerDirectoryRequestCount'],
    ['CustomerDirectoryOpenRequestCountIndex', 'customerDirectoryOpenRequestCount'],
    ['CustomerDirectoryUpdatedAtIndex', 'customerDirectoryUpdatedAt'],
  ] as const;
  for (const [indexName, sortAttribute] of customerDirectoryIndexes) {
    customersTable.addGlobalSecondaryIndex({
      indexName,
      partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: sortAttribute, type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }

  developerPlatformTable.addGlobalSecondaryIndex({
    indexName: 'LookupKeyIndex',
    partitionKey: { name: 'lookupKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'lookupSortKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const developerPlatformKey = new kms.Key(stack, 'DeveloperPlatformKey', {
    description:
      'Envelope key for developer platform Webhook secrets, connector credentials, ' +
      'cursor state, and connector runtime configuration.',
    enableKeyRotation: true,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });
  const { connectorRuntimeConfiguration } = input;
  const connectorRuntimeSecret = connectorRuntimeConfiguration
    ? new secretsmanager.Secret(stack, 'ConnectorRuntimeSecret', {
      description:
        'Provider configuration and signing secrets loaded only by connector runtimes.',
      encryptionKey: developerPlatformKey,
      secretStringValue: cdk.SecretValue.cfnParameter(connectorRuntimeConfiguration),
    })
    : undefined;
  connectorRuntimeSecret?.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

  requestIntakeTable.addGlobalSecondaryIndex({
    indexName: 'RequestQueueIndex',
    partitionKey: { name: 'queueKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'queueRecordKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  requestIntakeTable.addGlobalSecondaryIndex({
    indexName: 'triage-team-queue-index',
    partitionKey: { name: 'triageTeamKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'triageQueueKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  requestIntakeTable.addGlobalSecondaryIndex({
    indexName: 'triage-owner-queue-index',
    partitionKey: { name: 'triageOwnerKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'triageQueueKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  requestIntakeTable.addGlobalSecondaryIndex({
    indexName: 'triage-wake-index',
    partitionKey: { name: 'triageWakeShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'triageNextWakeAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const teamIssueEventsTable = new dynamodb.Table(stack, 'TeamIssueEventsTable', {
    partitionKey: { name: 'directoryTeamIssueId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'eventId', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const projectDirectoryTable = new dynamodb.Table(stack, 'ProjectDirectoryTable', {
    partitionKey: { name: 'directoryId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'entryKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });
  projectDirectoryTable.addGlobalSecondaryIndex({
    indexName: 'WebhookAuthorizationIndex',
    partitionKey: {
      name: 'webhookAuthorizationKey',
      type: dynamodb.AttributeType.STRING,
    },
    sortKey: {
      name: 'webhookAuthorizationSortKey',
      type: dynamodb.AttributeType.STRING,
    },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const auditEventsTable = new dynamodb.Table(stack, 'AuditEventsTable', {
    partitionKey: { name: 'directoryId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'eventId', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    stream: dynamodb.StreamViewType.NEW_IMAGE,
    timeToLiveAttribute: 'expiresAt',
  });

  for (const [id, partitionKey, sortKey] of [
    ['WorkspaceOccurredAtIndex', 'workspaceKey', 'workspaceEventKey'],
    ['EntityOccurredAtIndex', 'entityKey', 'entityEventKey'],
    ['ActorOccurredAtIndex', 'actorKey', 'actorEventKey'],
    ['TargetOccurredAtIndex', 'targetKey', 'targetEventKey'],
  ] as const) {
    auditEventsTable.addGlobalSecondaryIndex({
      indexName: id,
      partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
      sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }

  const processedAuditEventsTable = new dynamodb.Table(stack, 'ProcessedAuditEventsTable', {
    partitionKey: { name: 'consumerName', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'eventId', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const workspaceAccessTable = new dynamodb.Table(stack, 'WorkspaceAccessTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const enterpriseIdentityTable = new dynamodb.Table(stack, 'EnterpriseIdentityTable', {
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    deletionProtection: true,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    stream: dynamodb.StreamViewType.NEW_IMAGE,
    timeToLiveAttribute: 'expiresAt',
  });

  const tenantAdministrationTable = new dynamodb.Table(stack, 'TenantAdministrationTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    stream: dynamodb.StreamViewType.NEW_IMAGE,
    timeToLiveAttribute: 'expiresAt',
  });

  const documentsTable = new dynamodb.Table(stack, 'DocumentsTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAtEpoch',
  });
  const documentPublicShareTokenSecret = new secretsmanager.Secret(
    stack,
    'DocumentPublicShareTokenSecret',
    {
      description:
        'Server-only HMAC key for idempotent mukuroji public document links.',
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 64,
      },
    },
  );
  documentPublicShareTokenSecret.applyRemovalPolicy(
    cdk.RemovalPolicy.RETAIN,
  );
  // One stable secret replaces the per-revision copies. Updating the stack
  // never creates another secret, so retained copies cannot pile up.
  const workspaceAuditPseudonymSecret = new secretsmanager.Secret(
    stack,
    'WorkspaceAuditPseudonymSecret',
    {
      description:
        'Stable Workspace audit pseudonym key shared by the API, tenant workers, and restore validation.',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      secretStringValue: cdk.SecretValue.cfnParameter(
        input.workspaceAuditPseudonymKey,
      ),
    },
  );

  // The construct ID differs from the parameter's: both live in the stack scope.
  const enterpriseIdentityTokenHashKeySecret = new secretsmanager.Secret(
    stack,
    'EnterpriseIdentityTokenHashKeySecret',
    {
      description:
        'Enterprise identity credential HMAC key read by trusted workers at cold start.',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      secretStringValue: cdk.SecretValue.cfnParameter(
        input.enterpriseIdentityTokenHashSecret,
      ),
    },
  );

  const collaborationTable = new dynamodb.Table(stack, 'WorkItemCollaborationTable', {
    partitionKey: { name: 'entityKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const workspaceSearchTable = new dynamodb.Table(stack, 'WorkspaceSearchTable', {
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    stream: dynamodb.StreamViewType.NEW_IMAGE,
    timeToLiveAttribute: 'expiresAt',
  });

  // Sparse: only search document rows carry `searchTitleKey` (their record key), so a keyword
  // search reads the small title fields of every document instead of the full rows (ADR 0037).
  workspaceSearchTable.addGlobalSecondaryIndex({
    indexName: 'SearchTitleIndex',
    partitionKey: { name: 'workspaceId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'searchTitleKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.INCLUDE,
    nonKeyAttributes: ['entityId', 'title', 'subtitle'],
  });

  const notificationsTable = new dynamodb.Table(stack, 'NotificationsTable', {
    partitionKey: { name: 'recipientKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'notificationKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const pushSubscriptionsTable = new dynamodb.Table(stack, 'PushSubscriptionsTable', {
    partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const agentRunsTable = new dynamodb.Table(stack, 'AgentRunsTable', {
    partitionKey: { name: 'directoryTeamId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    // Agent telemetry usage rows and their export receipts (ADR 0061) and the GitHub Actions dispatch
    // rows (ADR 0147) carry this attribute; Agent Runs and their settings never expire.
    timeToLiveAttribute: 'usageExpiresAt',
  });

  agentRunsTable.addGlobalSecondaryIndex({
    indexName: 'WorkItemRunIndex',
    partitionKey: { name: 'workItemRunKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'workItemRunSortKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  agentRunsTable.addGlobalSecondaryIndex({
    indexName: 'ActiveRunIndex',
    partitionKey: { name: 'activeRunPartition', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'activeRunSortKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  // Finished runs by Team and finish time, failed runs in their own partition. Only the finish
  // writes the keys, and the projection keeps what the Factory board needs to find Work Items.
  agentRunsTable.addGlobalSecondaryIndex({
    indexName: 'FinishedRunIndex',
    partitionKey: { name: 'finishedRunPartition', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'finishedRunSortKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.INCLUDE,
    nonKeyAttributes: ['runId', 'workItemId', 'outcome', 'finishedAt'],
  });

  // Teams that file runs to Triage and failed runs waiting to be filed; both partitions stay small.
  agentRunsTable.addGlobalSecondaryIndex({
    indexName: 'AgentRunTriageIndex',
    partitionKey: { name: 'triageIndexPartition', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'triageIndexSortKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.INCLUDE,
    nonKeyAttributes: ['workspaceId', 'teamId', 'runId'],
  });

  notificationsTable.addGlobalSecondaryIndex({
    indexName: 'RecipientStatusIndex',
    partitionKey: { name: 'recipientStatusKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'notificationKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  notificationsTable.addGlobalSecondaryIndex({
    indexName: 'SlackDeliveryIndex',
    partitionKey: { name: 'slackQueueShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'slackNextAttemptAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  // Sparse: only notifications queued while an Email sender is configured carry these keys.
  notificationsTable.addGlobalSecondaryIndex({
    indexName: 'EmailDeliveryIndex',
    partitionKey: { name: 'emailQueueShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'emailNextAttemptAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  // Sparse: only notifications queued while a VAPID public key is configured carry these keys.
  notificationsTable.addGlobalSecondaryIndex({
    indexName: 'PushDeliveryIndex',
    partitionKey: { name: 'pushQueueShard', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'pushNextAttemptAt', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  const focusTable = new dynamodb.Table(stack, 'FocusTable', {
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });

  const realtimeSessionsTable = new dynamodb.Table(stack, 'RealtimeSessionsTable', {
    partitionKey: { name: 'connectionId', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });
  realtimeSessionsTable.addGlobalSecondaryIndex({
    indexName: 'ScopeConnectionsIndex',
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'connectionId', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  const fileProofingTable = new dynamodb.Table(stack, 'FileProofingTable', {
    partitionKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    timeToLiveAttribute: 'expiresAt',
  });
  fileProofingTable.addGlobalSecondaryIndex({
    indexName: 'FileIdIndex',
    partitionKey: { name: 'fileId', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'scopeKey', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  return {
    workItemsTable,
    workItemConfigurationTable,
    automationTable,
    planningTable,
    capacityPlanningTable,
    developerPlatformTable,
    analyticsTable,
    requestIntakeTable,
    customersTable,
    developerPlatformKey,
    connectorRuntimeSecret,
    teamIssueEventsTable,
    projectDirectoryTable,
    auditEventsTable,
    processedAuditEventsTable,
    workspaceAccessTable,
    enterpriseIdentityTable,
    tenantAdministrationTable,
    documentsTable,
    documentPublicShareTokenSecret,
    workspaceAuditPseudonymSecret,
    enterpriseIdentityTokenHashKeySecret,
    collaborationTable,
    workspaceSearchTable,
    notificationsTable,
    pushSubscriptionsTable,
    agentRunsTable,
    focusTable,
    realtimeSessionsTable,
    fileProofingTable,
  };
}
