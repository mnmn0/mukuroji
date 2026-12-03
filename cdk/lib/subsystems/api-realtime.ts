import * as cdk from 'aws-cdk-lib';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigatewayv2Integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import {
  resolveLambdaHandlerEntry,
  type LambdaBuildPaths,
} from '../config/lambda-build-paths';
import { deployOnlyWhen } from '../config/conditional-resources';
import type { StackParameters } from '../config/stack-parameters';
import { ManagedPolicyPrincipal } from '../policies/managed-policy-principal';
import type { DataStoreResources } from './data-stores';
import type { FileStorageResources } from './file-storage';
import {
  bindRuntimeControls,
  RUNTIME_CONTROL_MAXIMUM_STALENESS_SECONDS,
  RUNTIME_CONTROL_MINIMUM_POLL_INTERVAL_SECONDS,
  type RuntimeControlResources,
} from './runtime-controls';
import type { WorkerChannels } from './workers/channels';
import { CALENDAR_CREDENTIAL_KMS_CONDITIONS, googleCalendarSecretArn, outlookCalendarSecretArn } from './workers/calendar-time-off';

/**
 * Inputs required to build the shared API Lambda runtime.
 */
export interface ApiRuntimeInput {
  /** Shared data stores used by API operations. */
  readonly dataStores: DataStoreResources;
  /** File storage resources used by upload, proofing, and import operations. */
  readonly fileStorage: FileStorageResources;
  /** Stable paths used to bundle the API Lambda. */
  readonly lambdaBuildPaths: LambdaBuildPaths;
  /** Stack parameters and derived security configuration. */
  readonly parameters: StackParameters;
  /** Dynamic operational controls shared by application runtimes. */
  readonly runtimeControls: RuntimeControlResources;
  /** Durable queues targeted by API mutations. */
  readonly workerChannels: WorkerChannels;
}

/**
 * Shared API runtime resources used by transports and storage policy configuration.
 */
export type ApiRuntimeResources = Readonly<{
  /** Lambda that runs the shared Hono API handler. */
  readonly apiFunction: lambdaNodejs.NodejsFunction;
}>;

/**
 * Inputs required to expose the API and build realtime WebSocket transport.
 */
export interface ApiTransportsAndRealtimeInput {
  /** Shared API Lambda runtime. */
  readonly apiRuntime: ApiRuntimeResources;
  /** Shared data stores used by realtime authentication and session handling. */
  readonly dataStores: DataStoreResources;
  /** File storage resources exposed through API configuration. */
  readonly fileStorage: FileStorageResources;
  /** Stable paths used to bundle the realtime Lambda. */
  readonly lambdaBuildPaths: LambdaBuildPaths;
  /** Stack parameters and derived transport configuration. */
  readonly parameters: StackParameters;
  /** Dynamic operational controls shared by application runtimes. */
  readonly runtimeControls: RuntimeControlResources;
  /** Durable queues exposed through API configuration. */
  readonly workerChannels: WorkerChannels;
  /**
   * Comma-separated origins the app is served from. Same-origin browser error reports from
   * these origins are accepted even when `ApiAllowedOrigins` lists only local origins.
   */
  readonly webBrowserOrigins: string;
  /** Agent analytics stream names (ADR 0118), when the deployment has the analytics store. */
  readonly agentAnalyticsStreamEnvironment?: Readonly<Record<string, string>>;
}

/**
 * Public API and realtime transport resources consumed by workers and outputs.
 */
export type ApiTransportsAndRealtimeResources = Readonly<{
  /** Live alias receiving all public API traffic. */
  readonly apiLiveAlias: lambda.Alias;
  /** HTTP API Gateway backed by the shared API handler. */
  readonly httpApi: apigatewayv2.HttpApi;
  /** Auto-deployed production WebSocket stage. */
  readonly realtimeWebSocketStage: apigatewayv2.WebSocketStage;
  /** Retained Workspace audit pseudonym secret shared with lifecycle workers. */
  readonly workspaceAuditPseudonymSecret: secretsmanager.ISecret;
}>;

/**
 * Creates an error-ratio expression for eligible API server errors.
 *
 * @param period - Aggregation window used for both eligible request metrics.
 * @returns A metric-math expression for the eligible server-error ratio.
 */
function createApiAvailabilityErrorRatioMetric(
  period: cdk.Duration,
): cloudwatch.MathExpression {
  const metricConfiguration = {
    namespace: 'Mukuroji/API',
    dimensionsMap: {
      Service: 'mukuroji-api',
    },
    period,
    statistic: 'Sum',
  };

  return new cloudwatch.MathExpression({
    expression: 'eligibleErrors / eligibleRequests',
    label: 'API availability error ratio',
    period,
    usingMetrics: {
      eligibleErrors: new cloudwatch.Metric({
        ...metricConfiguration,
        metricName: 'EligibleServerErrorCount',
      }),
      eligibleRequests: new cloudwatch.Metric({
        ...metricConfiguration,
        metricName: 'EligibleRequestCount',
      }),
    },
  });
}

/** Exact transform-free header required by the API configuration loader. */
const apiRuntimeConfigurationEnvelopeHeader =
  'mukuroji-api-runtime-configuration-v3\n';

/**
 * Creates one encoded line tuple for deterministic configuration ordering.
 *
 * @param name - Canonical environment-variable name.
 * @param kind - Whether the decoded payload is a value or nested secret ARN.
 * @param source - Deployment-time string encoded by CloudFormation.
 * @returns Sortable immutable line tuple.
 */
function createApiRuntimeConfigurationLine(
  name: string,
  kind: 'secret' | 'value',
  source: string,
): readonly [string, 'secret' | 'value', string] {
  return [name, kind, source];
}

/**
 * Creates the single retained API configuration secret.
 *
 * The secret keeps one stable identity: a deploy that changes configuration
 * updates its value in place instead of creating another secret. The
 * envelope carries the operator revision, and each published API version
 * expects exactly that revision, reading the previous secret version while
 * a rollout is still in flight. The line envelope uses ordinary Fn::Join and
 * Fn::Base64 intrinsics, so NoEcho parameter values are written only into the
 * secret and never into the template. The stack has no Transform, so there is
 * no processed template that could hold them either.
 *
 * @param scope - Stack that owns the configuration secret.
 * @param constructId - Stable construct identifier.
 * @param configurationRevision - Operator-incremented configuration revision.
 * @param description - Operational purpose shown in Secrets Manager.
 * @param values - Canonical API environment names and deployment-time values.
 * @param secretValues - Canonical names whose values are loaded from nested secrets.
 * @param valueConditions - Conditions that replace disabled values with empty values.
 * @returns The retained configuration secret.
 */
function createApiRuntimeConfigurationSecret(
  scope: cdk.Stack,
  constructId: string,
  configurationRevision: string,
  description: string,
  values: Readonly<Record<string, string>>,
  secretValues: Readonly<Record<string, secretsmanager.ISecret>> = {},
  valueConditions: Readonly<Record<string, cdk.CfnCondition>> = {},
): secretsmanager.Secret {
  const duplicateName = Object.keys(secretValues)
    .find((name) => Object.hasOwn(values, name));
  if (duplicateName) {
    throw new Error(
      `API runtime configuration source ${duplicateName} is duplicated.`,
    );
  }
  const lines = [
    ...Object.entries(values).map(([name, value]) =>
      createApiRuntimeConfigurationLine(name, 'value', value)),
    ...Object.entries(secretValues).map(([name, secret]) =>
      createApiRuntimeConfigurationLine(name, 'secret', secret.secretArn)),
  ].sort(([leftName], [rightName]) =>
    leftName < rightName ? -1 : leftName > rightName ? 1 : 0);
  if (lines.length === 0 ||
      lines.some(([name]) => !/^[A-Z][A-Z0-9_]*$/.test(name))) {
    throw new Error('API runtime configuration names are invalid.');
  }
  const secretStringParts: string[] = [
    `${apiRuntimeConfigurationEnvelopeHeader}revision:`,
    cdk.Fn.base64(configurationRevision),
  ];
  for (const [name, kind, source] of lines) {
    const condition = valueConditions[name];
    if (condition) {
      secretStringParts.push(cdk.Fn.conditionIf(
        condition.logicalId,
        cdk.Fn.join('', [`\n${kind}:${name}:`, cdk.Fn.base64(source)]),
        `\nvalue:${name}:`,
      ).toString());
      continue;
    }
    secretStringParts.push(`\n${kind}:${name}:`);
    secretStringParts.push(cdk.Fn.base64(source));
  }
  secretStringParts.push('\n');

  return new secretsmanager.Secret(scope, constructId, {
    description,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    secretStringValue: cdk.SecretValue.unsafePlainText(
      cdk.Fn.join('', secretStringParts),
    ),
  });
}

/**
 * Stores complete API configuration outside Lambda's 4 KB environment quota
 * in one stable secret and grants the API execution role read access to it.
 *
 * @param scope - Stack that owns the configuration secrets.
 * @param input - API resources, parameters, and runtime controls.
 * @param apiFunction - Replacement API function receiving only secret ARNs.
 * @param httpApi - HTTP API whose stable endpoint is exposed to automation.
 * @param realtimeWebSocketStage - WebSocket stage exposed to the API.
 * @returns The retained pseudonym secret shared with trusted lifecycle workers.
 */
function bindApiRuntimeConfiguration(
  scope: cdk.Stack,
  input: ApiTransportsAndRealtimeInput,
  apiFunction: lambdaNodejs.NodejsFunction,
  httpApi: apigatewayv2.HttpApi,
  realtimeWebSocketStage: apigatewayv2.WebSocketStage,
): secretsmanager.ISecret {
  const {
    analyticsTable,
    auditEventsTable,
    automationTable,
    capacityPlanningTable,
    collaborationTable,
    customersTable,
    connectorRuntimeSecret,
    developerPlatformKey,
    developerPlatformTable,
    documentPublicShareTokenSecret,
    documentsTable,
    enterpriseIdentityTable,
    tenantAdministrationTable,
    notificationsTable,
    focusTable,
    planningTable,
    projectDirectoryTable,
    pushSubscriptionsTable,
    agentRunsTable,
    realtimeSessionsTable,
    requestIntakeTable,
    teamIssueEventsTable,
    workItemConfigurationTable,
    workItemsTable,
    workspaceAccessTable,
    workspaceSearchTable,
  } = input.dataStores;
  const {
    auditExportBucket,
    fileBucket,
    fileProofingTable,
    workItemImportBucket,
  } = input.fileStorage;
  const {
    auditRetentionDays,
    apiRuntimeConfigurationRevision,
    automationInboundWebhookSecretPrefix,
    automationWebhookSecretPrefix,
    cognitoEnterpriseIdpName,
    cognitoHostedUiDomain,
    cognitoSsoRedirectUri,
    cognitoSsoUserPoolClientId,
    cognitoUserPoolClientId,
    cognitoUserPoolId,
    enterpriseIdentityTokenHashSecret,
    enterpriseSsoStateSecret,
    fileDownloadUrlTtlSeconds,
    fileRetentionDays,
    fileUploadUrlTtlSeconds,
    requestRateLimitPerHour,
    notificationReminderDefaultDays,
    requestTokenHashSecret,
    edgeOriginSecret,
    webPushVapidPublicKey,
    notificationEmailSender,
    systemAdminGroups,
    apiAllowedOrigins,
    workspaceDirectoryId,
  } = input.parameters;
  const {
    auditExportQueue,
    slackIngestQueue,
    webhookDeliveryQueue,
    workItemImportQueue,
  } = input.workerChannels;
  const enterpriseSsoConfigured = new cdk.CfnCondition(scope, 'EnterpriseSsoConfigured', {
    expression: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(enterpriseSsoStateSecret.valueAsString, '')),
  });
  const workspaceAuditPseudonymSecret =
    input.dataStores.workspaceAuditPseudonymSecret;

  const configurationSecret = createApiRuntimeConfigurationSecret(
    scope,
    'ApiRuntimeConfigurationSecret',
    apiRuntimeConfigurationRevision.valueAsString,
    'Complete API runtime configuration, updated in place on each revision.',
    {
      ALLOWED_ORIGINS: apiAllowedOrigins.valueAsString,
      WEB_APP_ORIGINS: input.webBrowserOrigins,
      AUTOMATION_INBOUND_WEBHOOK_BASE_URL: httpApi.apiEndpoint,
      MUKUROJI_RUNTIME_CONTROL_APPCONFIG_APPLICATION_ID:
        input.runtimeControls.applicationId,
      MUKUROJI_RUNTIME_CONTROL_APPCONFIG_CONFIGURATION_PROFILE_ID:
        input.runtimeControls.configurationProfileId,
      MUKUROJI_RUNTIME_CONTROL_APPCONFIG_ENVIRONMENT_ID:
        input.runtimeControls.environmentId,
      MUKUROJI_RUNTIME_CONTROL_MAX_STALE_SECONDS:
        String(RUNTIME_CONTROL_MAXIMUM_STALENESS_SECONDS),
      MUKUROJI_RUNTIME_CONTROL_MIN_POLL_INTERVAL_SECONDS:
        String(RUNTIME_CONTROL_MINIMUM_POLL_INTERVAL_SECONDS),
      MUKUROJI_RUNTIME_CONTROL_SCOPE: 'api',
      REALTIME_WEBSOCKET_URL: realtimeWebSocketStage.url,
      // Document mutations post content-free change signals to subscribers.
      WEBSOCKET_CALLBACK_ENDPOINT: realtimeWebSocketStage.callbackUrl,
      COGNITO_CLIENT_ID: cognitoUserPoolClientId,
      COGNITO_ENTERPRISE_IDP_NAME:
        cognitoEnterpriseIdpName.valueAsString,
      COGNITO_HOSTED_UI_DOMAIN: cognitoHostedUiDomain.valueAsString,
      COGNITO_SSO_CLIENT_ID: cognitoSsoUserPoolClientId.valueAsString,
      COGNITO_SSO_REDIRECT_URI: cognitoSsoRedirectUri.valueAsString,
      COGNITO_USER_POOL_ID: cognitoUserPoolId,
      SYSTEM_ADMIN_GROUPS: systemAdminGroups.valueAsString,
      MUKUROJI_WORKSPACE_DIRECTORY_ID: workspaceDirectoryId.valueAsString,
      ANALYTICS_SCHEDULE_INDEX_NAME: 'ScheduleDueIndex',
      ANALYTICS_TABLE_NAME: analyticsTable.tableName,
      AUDIT_EVENTS_TABLE_NAME: auditEventsTable.tableName,
      AUDIT_RETENTION_DAYS: auditRetentionDays.valueAsString,
      AUTOMATION_INBOUND_WEBHOOK_SECRET_PREFIX:
        automationInboundWebhookSecretPrefix,
      AUTOMATION_TABLE_NAME: automationTable.tableName,
      AUTOMATION_WEBHOOK_SECRET_PREFIX: automationWebhookSecretPrefix,
      COLLABORATION_TABLE_NAME: collaborationTable.tableName,
      CUSTOMERS_TABLE_NAME: customersTable.tableName,
      // Blank when the connectors module is absent: the API then loads no provider.
      CONNECTOR_RUNTIME_CONFIGURATION_SECRET_ARN:
        connectorRuntimeSecret?.secretArn ?? '',
      DEVELOPER_PLATFORM_CONNECTOR_KMS_KEY_ID: developerPlatformKey.keyArn,
      DEVELOPER_PLATFORM_LOOKUP_INDEX_NAME: 'LookupKeyIndex',
      DEVELOPER_PLATFORM_STATE_KMS_KEY_ID: developerPlatformKey.keyArn,
      // Workspace AI provider API keys reuse the envelope key under their own
      // encryption context instead of one Secrets Manager secret per key.
      AI_ASSISTANCE_PROVIDER_CREDENTIAL_KMS_KEY_ID: developerPlatformKey.keyArn,
      // Members' Google Calendar refresh tokens use the same envelope key (ADR 0135).
      CALENDAR_CREDENTIAL_KMS_KEY_ID: developerPlatformKey.keyArn,
      DEVELOPER_PLATFORM_TABLE_NAME: developerPlatformTable.tableName,
      DEVELOPER_PLATFORM_WEBHOOK_KMS_KEY_ID: developerPlatformKey.keyArn,
      DOCUMENTS_TABLE_NAME: documentsTable.tableName,
      ENTERPRISE_IDENTITY_TABLE_NAME: enterpriseIdentityTable.tableName,
      TENANT_ADMINISTRATION_TABLE_NAME: tenantAdministrationTable.tableName,
      TEAM_ISSUE_EVENTS_TABLE_NAME: teamIssueEventsTable.tableName,
      PROJECT_DIRECTORY_TABLE_NAME: projectDirectoryTable.tableName,
      WORKSPACE_ACCESS_TABLE_NAME: workspaceAccessTable.tableName,
      WORKSPACE_SEARCH_TABLE_NAME: workspaceSearchTable.tableName,
      WORK_ITEMS_TABLE_NAME: workItemsTable.tableName,
      FILE_BUCKET_NAME: fileBucket.bucketName,
      FILE_DOWNLOAD_URL_TTL_SECONDS:
        fileDownloadUrlTtlSeconds.valueAsString,
      FILE_PROOFING_TABLE_NAME: fileProofingTable.tableName,
      FILE_RETENTION_DAYS: fileRetentionDays.valueAsString,
      FILE_UPLOAD_URL_TTL_SECONDS: fileUploadUrlTtlSeconds.valueAsString,
      // The same parameter feeds the notification schedule, so both see one set of defaults.
      NOTIFICATION_REMINDER_DEFAULT_DAYS: notificationReminderDefaultDays.valueAsString,
      // Read only to tell members on the settings screen whether Email can be delivered.
      NOTIFICATION_EMAIL_SENDER: notificationEmailSender.valueAsString,
      NOTIFICATIONS_STATUS_INDEX_NAME: 'RecipientStatusIndex',
      NOTIFICATIONS_TABLE_NAME: notificationsTable.tableName,
      PUSH_SUBSCRIPTIONS_TABLE_NAME: pushSubscriptionsTable.tableName,
      AGENT_RUNS_TABLE_NAME: agentRunsTable.tableName,
      WEB_PUSH_VAPID_PUBLIC_KEY: webPushVapidPublicKey.valueAsString,
      FOCUS_TABLE_NAME: focusTable.tableName,
      CAPACITY_PLANNING_TABLE_NAME: capacityPlanningTable.tableName,
      PLANNING_TABLE_NAME: planningTable.tableName,
      REALTIME_SESSIONS_TABLE_NAME: realtimeSessionsTable.tableName,
      REQUEST_INTAKE_TABLE_NAME: requestIntakeTable.tableName,
      REQUEST_QUEUE_INDEX_NAME: 'RequestQueueIndex',
      REQUEST_RATE_LIMIT_PER_HOUR: requestRateLimitPerHour.valueAsString,
      TRIAGE_OWNER_ACTIVITY_INDEX_NAME: 'triage-owner-activity-index',
      TRIAGE_TEAM_ACTIVITY_INDEX_NAME: 'triage-team-activity-index',
      TRIAGE_WAKE_INDEX_NAME: 'triage-wake-index',
      WEBHOOK_DELIVERY_QUEUE_URL: webhookDeliveryQueue.queueUrl,
      WORK_ITEM_CONFIGURATION_TABLE_NAME:
        workItemConfigurationTable.tableName,
      WORK_ITEM_IMPORT_BUCKET_NAME: workItemImportBucket.bucketName,
      WORK_ITEM_IMPORT_QUEUE_URL: workItemImportQueue.queueUrl,
      AUDIT_EXPORT_BUCKET_NAME: auditExportBucket.bucketName,
      AUDIT_EXPORT_QUEUE_URL: auditExportQueue.queueUrl,
      SLACK_INGEST_QUEUE_URL: slackIngestQueue.queueUrl,
      ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET:
        enterpriseIdentityTokenHashSecret.valueAsString,
      ENTERPRISE_SSO_STATE_SECRET: enterpriseSsoStateSecret.valueAsString,
      REQUEST_TOKEN_HASH_SECRET: requestTokenHashSecret.valueAsString,
      MUKUROJI_EDGE_ORIGIN_SECRET: edgeOriginSecret.valueAsString,
      // Blank without the analytics store: the API then writes no analytics rows (ADR 0118).
      AGENT_ANALYTICS_EVENTS_STREAM_NAME:
        input.agentAnalyticsStreamEnvironment?.AGENT_ANALYTICS_EVENTS_STREAM_NAME ?? '',
      AGENT_ANALYTICS_RUNS_STREAM_NAME:
        input.agentAnalyticsStreamEnvironment?.AGENT_ANALYTICS_RUNS_STREAM_NAME ?? '',
      AGENT_ANALYTICS_WORK_ITEMS_STREAM_NAME:
        input.agentAnalyticsStreamEnvironment?.AGENT_ANALYTICS_WORK_ITEMS_STREAM_NAME ?? '',
    },
    {
      DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET:
        documentPublicShareTokenSecret,
      MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY:
        workspaceAuditPseudonymSecret,
    },
    { ENTERPRISE_SSO_STATE_SECRET: enterpriseSsoConfigured },
  );

  apiFunction.addEnvironment(
    'MUKUROJI_API_RUNTIME_CONFIG_SECRET_ARN',
    configurationSecret.secretArn,
  );
  apiFunction.addEnvironment(
    'MUKUROJI_API_RUNTIME_CONFIG_REVISION',
    apiRuntimeConfigurationRevision.valueAsString,
  );
  configurationSecret.grantRead(apiFunction);
  documentPublicShareTokenSecret.grantRead(apiFunction);
  workspaceAuditPseudonymSecret.grantRead(apiFunction);
  return workspaceAuditPseudonymSecret;
}

/**
 * Builds the shared API Lambda, environment, grants, and focused IAM policies.
 *
 * @param scope Stack scope used directly to preserve existing construct paths.
 * @param input Shared parameters, stores, file resources, queues, and Lambda build paths.
 * @returns API runtime resources consumed by transports and file policy configuration.
 */
export function buildApiRuntime(
  scope: cdk.Stack,
  input: ApiRuntimeInput,
): ApiRuntimeResources {
  const {
    analyticsTable,
    auditEventsTable,
    automationTable,
    capacityPlanningTable,
    collaborationTable,
    customersTable,
    connectorRuntimeSecret,
    developerPlatformKey,
    developerPlatformTable,
    documentsTable,
    enterpriseIdentityTable,
    tenantAdministrationTable,
    notificationsTable,
    pushSubscriptionsTable,
    agentRunsTable,
    focusTable,
    planningTable,
    projectDirectoryTable,
    realtimeSessionsTable,
    requestIntakeTable,
    teamIssueEventsTable,
    workItemConfigurationTable,
    workItemsTable,
    workspaceAccessTable,
    workspaceSearchTable,
  } = input.dataStores;
  const {
    auditExportBucket,
    fileBucket,
    fileProofingTable,
    workItemImportBucket,
  } = input.fileStorage;
  const {
    aiBedrockDestinationModelArns,
    aiBedrockDestinationModelArnsConfigured,
    aiBedrockInputPricePerMillionTokensUsd,
    aiBedrockModelArn,
    aiBedrockModelId,
    aiBedrockOutputPricePerMillionTokensUsd,
    automationInboundWebhookSecretArn,
    automationWebhookSecretArn,
    cognitoUserPoolArn,
  } = input.parameters;
  const {
    auditExportQueue,
    slackIngestQueue,
    webhookDeliveryQueue,
    workItemImportQueue,
  } = input.workerChannels;
  const {
    depsLockFilePath,
    projectRoot,
  } = input.lambdaBuildPaths;
  const apiFunction = new lambdaNodejs.NodejsFunction(
    scope,
    'ApiFunction',
    {
      entry: resolveLambdaHandlerEntry(input.lambdaBuildPaths, 'api.handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      tracing: lambda.Tracing.ACTIVE,
      functionName: `${cdk.Names.uniqueResourceName(scope, {
        allowedSpecialCharacters: '-',
        maxLength: 56,
        separator: '-',
      })}-api`,
      depsLockFilePath,
      projectRoot,
      // ADR 0118's 25-hour closure wait assumes this timeout; revisit it when raising the timeout.
      timeout: cdk.Duration.seconds(20),
      memorySize: 512,
      description: 'Bundled shared Hono handler for the mukuroji Function URL and HTTP API.',
      currentVersionOptions: {
        description: cdk.Fn.join(' ', [
          'API runtime configuration revision',
          input.parameters.apiRuntimeConfigurationRevision.valueAsString,
          'application commit',
          input.parameters.applicationCommitSha.valueAsString,
          // Published versions keep the tracing mode they were created with, so a
          // tracing change must publish a new version for the live alias.
          'tracing',
          input.parameters.lambdaTracingMode.valueAsString,
        ]),
      },
      bundling: {
        bundleAwsSDK: true,
        minify: true,
        sourceMap: true,
        target: 'node22',
      },
    },
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_ALLOWED_MODEL_IDS',
    aiBedrockModelId.valueAsString,
  );
  apiFunction.addEnvironment(
    'MUKUROJI_APPLICATION_COMMIT_SHA',
    input.parameters.applicationCommitSha.valueAsString,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_BEDROCK_REGION',
    cdk.Aws.REGION,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_DEFAULT_MODEL_ID',
    aiBedrockModelId.valueAsString,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD',
    aiBedrockInputPricePerMillionTokensUsd.valueAsString,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD',
    aiBedrockOutputPricePerMillionTokensUsd.valueAsString,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_TABLE_NAME',
    workspaceSearchTable.tableName,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_EXTERNAL_PROVIDERS',
    input.parameters.aiExternalProviders.valueAsString,
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE',
    '32',
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE',
    '4',
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE',
    '32000000',
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE',
    '4000000',
  );
  apiFunction.addEnvironment(
    'AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION',
    '1000000',
  );
  bindRuntimeControls(input.runtimeControls, apiFunction, 'api', false);

  if (!apiFunction.role) {
    throw new Error('API Lambda execution role was not created.');
  }
  const apiRole = apiFunction.role;
  // The API's DynamoDB and queue access lives in customer-managed policies. IAM caps a role's
  // inline policies at 10,240 characters in total, and the API role's statements exceed that
  // once CloudFormation resolves the ARNs; each managed policy has its own 6,144 characters.
  const apiTableDataPolicy = new iam.ManagedPolicy(scope, 'ApiTableDataPolicy', {
    roles: [apiRole],
  });
  const apiTableDataGrantee = new ManagedPolicyPrincipal(apiRole, apiTableDataPolicy);
  workItemsTable.grants.readWriteData(apiTableDataGrantee);
  teamIssueEventsTable.grants.readWriteData(apiTableDataGrantee);
  projectDirectoryTable.grants.readWriteData(apiTableDataGrantee);
  auditEventsTable.grants.readWriteData(apiTableDataGrantee);
  workspaceAccessTable.grants.readWriteData(apiTableDataGrantee);
  tenantAdministrationTable.grants.readWriteData(apiTableDataGrantee);
  documentsTable.grants.readWriteData(apiTableDataGrantee);
  collaborationTable.grants.readWriteData(apiTableDataGrantee);
  customersTable.grants.readWriteData(apiTableDataGrantee);
  fileProofingTable.grants.readWriteData(apiTableDataGrantee);
  notificationsTable.grants.readWriteData(apiTableDataGrantee);
  pushSubscriptionsTable.grants.readWriteData(apiTableDataGrantee);
  agentRunsTable.grants.readWriteData(apiTableDataGrantee);
  apiTableDataPolicy.addStatements(new iam.PolicyStatement({
    actions: [
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'dynamodb:Query',
    ],
    resources: [focusTable.tableArn],
  }));
  workspaceSearchTable.grants.readWriteData(apiTableDataGrantee);
  realtimeSessionsTable.grants.readWriteData(apiTableDataGrantee);
  apiTableDataPolicy.addStatements(new iam.PolicyStatement({
    actions: ['dynamodb:DescribeTable'],
    resources: [
      auditEventsTable.tableArn,
      workItemsTable.tableArn,
      workspaceAccessTable.tableArn,
    ],
  }));
  // The Planning, Analytics, and Work Item configuration statements have the same actions and
  // each sit in a different policy, so CDK does not merge them and each table keeps a
  // statement of its own.
  // BatchGetItem reads the Work Item links of one Project for a Project-scoped Planning read.
  apiTableDataPolicy.addStatements(new iam.PolicyStatement({
    actions: [
      'dynamodb:BatchGetItem',
      'dynamodb:DeleteItem',
      'dynamodb:DescribeTable',
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'dynamodb:Query',
      'dynamodb:UpdateItem',
    ],
    resources: [planningTable.tableArn],
  }));
  const apiAnalyticsTablePolicy = new iam.ManagedPolicy(scope, 'ApiAnalyticsTablePolicy', {
    roles: [apiRole],
    statements: [
      new iam.PolicyStatement({
        actions: [
          // Analytics reads per-Work-Item history rows in batches (ADR 0042).
          'dynamodb:BatchGetItem',
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [analyticsTable.tableArn],
      }),
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${analyticsTable.tableArn}/index/TimeEntryTeamDateIndex`],
      }),
      // Time entry writes recheck the Team's month close rows inside their transaction.
      new iam.PolicyStatement({
        actions: ['dynamodb:ConditionCheckItem'],
        resources: [analyticsTable.tableArn],
        conditions: {
          'ForAnyValue:StringEquals': {
            'dynamodb:EnclosingOperation': ['TransactWriteItems'],
          },
        },
      }),
    ],
  });
  const apiFeatureDataPolicy = new iam.ManagedPolicy(scope, 'ApiFeatureDataPolicy', {
    roles: [apiRole],
    statements: [
      new iam.PolicyStatement({
        actions: [
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          // The Workspace workload view reads every Team record of one Workspace partition.
          'dynamodb:Query',
        ],
        resources: [capacityPlanningTable.tableArn],
      }),
      new iam.PolicyStatement({
        actions: [
          'dynamodb:ConditionCheckItem',
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:Scan',
          'dynamodb:UpdateItem',
        ],
        resources: [automationTable.tableArn, `${automationTable.tableArn}/index/*`],
      }),
      new iam.PolicyStatement({
        actions: [
          'dynamodb:BatchWriteItem',
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [enterpriseIdentityTable.tableArn],
      }),
      new iam.PolicyStatement({
        actions: [
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [workItemConfigurationTable.tableArn],
      }),
      new iam.PolicyStatement({
        actions: [
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [
          requestIntakeTable.tableArn,
          `${requestIntakeTable.tableArn}/index/*`,
        ],
      }),
      new iam.PolicyStatement({
        actions: [
          // Work Item Slack messages are read in batches (ADR 0113).
          'dynamodb:BatchGetItem',
          'dynamodb:ConditionCheckItem',
          'dynamodb:DeleteItem',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [developerPlatformTable.tableArn],
      }),
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [
          `${developerPlatformTable.tableArn}/index/LookupKeyIndex`,
        ],
      }),
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [
          auditExportQueue.queueArn,
          slackIngestQueue.queueArn,
          webhookDeliveryQueue.queueArn,
          workItemImportQueue.queueArn,
        ],
      }),
      // The operator creates the Slack app secret; without it the Slack routes answer not configured (ADR 0113).
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [scope.formatArn({
          service: 'secretsmanager',
          resource: 'secret',
          resourceName: 'mukuroji/slack-ingest-??????',
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
        })],
      }),
      // The operator creates the Outlook and Google calendar secrets; without them no calendar is read (ADR 0135).
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [outlookCalendarSecretArn(scope), googleCalendarSecretArn(scope)],
      }),
      // Members connect their own Google Calendar; the refresh token is sealed under its own context.
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [developerPlatformKey.keyArn],
        conditions: CALENDAR_CREDENTIAL_KMS_CONDITIONS,
      }),
    ],
  });
  const apiTransactionConditionPolicy = new iam.ManagedPolicy(
    scope,
    'ApiTransactionConditionPolicy',
    {
      roles: [apiRole],
      statements: [
        new iam.PolicyStatement({
          actions: ['dynamodb:ConditionCheckItem'],
          resources: [
            workItemsTable.tableArn,
            requestIntakeTable.tableArn,
            projectDirectoryTable.tableArn,
            workspaceAccessTable.tableArn,
            planningTable.tableArn,
            enterpriseIdentityTable.tableArn,
            workItemConfigurationTable.tableArn,
            documentsTable.tableArn,
            collaborationTable.tableArn,
            fileProofingTable.tableArn,
            focusTable.tableArn,
            workspaceSearchTable.tableArn,
            customersTable.tableArn,
          ],
          conditions: {
            'ForAnyValue:StringEquals': {
              'dynamodb:EnclosingOperation': ['TransactWriteItems'],
            },
          },
        }),
        new iam.PolicyStatement({
          actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem'],
          resources: [auditEventsTable.tableArn],
          conditions: {
            'ForAnyValue:StringEquals': {
              'dynamodb:EnclosingOperation': ['TransactWriteItems'],
            },
          },
        }),
      ],
    },
  );
  // The API must not serve requests before its data permissions exist.
  const apiFunctionResource = apiFunction.node.defaultChild;
  if (!apiFunctionResource) {
    throw new Error('API Lambda function resource was not created.');
  }
  for (const policy of [
    apiTableDataPolicy,
    apiAnalyticsTablePolicy,
    apiFeatureDataPolicy,
    apiTransactionConditionPolicy,
  ]) {
    apiFunctionResource.node.addDependency(policy);
  }
  const apiBedrockModelInvokePolicy = new iam.Policy(
    scope,
    'ApiBedrockModelInvokePolicy',
    {
      statements: [new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [aiBedrockModelArn.valueAsString],
      })],
    },
  );
  apiRole.attachInlinePolicy(apiBedrockModelInvokePolicy);
  const apiBedrockModelInvokePolicyResource = apiBedrockModelInvokePolicy.node.defaultChild;
  if (!(apiBedrockModelInvokePolicyResource instanceof iam.CfnPolicy)) {
    throw new Error('API Bedrock model IAM policy was not created.');
  }
  apiBedrockModelInvokePolicyResource.cfnOptions.condition = input.parameters.aiAssistanceConfigured;
  const apiBedrockDestinationModelInvokePolicy = new iam.Policy(
    scope,
    'ApiBedrockDestinationModelInvokePolicy',
    {
      statements: [new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: cdk.Fn.split(
          ',',
          aiBedrockDestinationModelArns.valueAsString,
        ),
        conditions: {
          StringEquals: {
            'bedrock:InferenceProfileArn': aiBedrockModelArn.valueAsString,
          },
        },
      })],
    },
  );
  apiRole.attachInlinePolicy(apiBedrockDestinationModelInvokePolicy);
  const apiBedrockDestinationModelInvokePolicyResource =
    apiBedrockDestinationModelInvokePolicy.node.defaultChild;
  if (!(apiBedrockDestinationModelInvokePolicyResource instanceof iam.CfnPolicy)) {
    throw new Error('API Bedrock destination-model IAM policy was not created.');
  }
  apiBedrockDestinationModelInvokePolicyResource.cfnOptions.condition =
    aiBedrockDestinationModelArnsConfigured;
  apiRole.attachInlinePolicy(new iam.Policy(
    scope,
    'ApiDeveloperPlatformKmsPolicy',
    {
      statements: [
        new iam.PolicyStatement({
          actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
          resources: [developerPlatformKey.keyArn],
          conditions: {
            StringEquals: {
              'kms:EncryptionContext:mukuroji:purpose': 'webhook',
              'kms:EncryptionContext:mukuroji:service':
                'developer-platform',
            },
          },
        }),
        new iam.PolicyStatement({
          actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
          resources: [developerPlatformKey.keyArn],
          conditions: {
            StringEquals: {
              'kms:EncryptionContext:mukuroji:purpose': 'connector',
              'kms:EncryptionContext:mukuroji:service':
                'developer-platform',
            },
          },
        }),
        new iam.PolicyStatement({
          actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
          resources: [developerPlatformKey.keyArn],
          conditions: {
            StringEquals: {
              'kms:EncryptionContext:mukuroji:purpose': 'platform-state',
              'kms:EncryptionContext:mukuroji:service':
                'developer-platform',
            },
          },
        }),
        new iam.PolicyStatement({
          actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
          resources: [developerPlatformKey.keyArn],
          conditions: {
            StringEquals: {
              'kms:EncryptionContext:mukuroji:purpose': 'provider-credential',
              'kms:EncryptionContext:mukuroji:service': 'ai-assistance',
            },
          },
        }),
      ],
    },
  ));
  connectorRuntimeSecret?.grantRead(apiFunction);
  apiRole.attachInlinePolicy(new iam.Policy(
    scope,
    'ApiAutomationWebhookSecretPolicy',
    {
      statements: [new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [automationWebhookSecretArn],
      })],
    },
  ));
  // Members and managers register Slack destinations from the settings screen (#399, ADR 0086).
  // Writes are limited to the personal and channel Slack subdirectories of each tenant namespace.
  apiRole.attachInlinePolicy(new iam.Policy(
    scope,
    'ApiNotificationSlackDestinationSecretPolicy',
    {
      statements: [new iam.PolicyStatement({
        actions: [
          'secretsmanager:CreateSecret',
          'secretsmanager:DeleteSecret',
          'secretsmanager:DescribeSecret',
          'secretsmanager:PutSecretValue',
        ],
        resources: ['slack', 'slack-channel'].map((directory) => scope.formatArn({
          service: 'secretsmanager',
          resource: 'secret',
          resourceName: `mukuroji/automation-webhooks/*/${directory}/*`,
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
        })),
      })],
    },
  ));
  apiRole.attachInlinePolicy(new iam.Policy(
    scope,
    'ApiAutomationInboundWebhookSecretPolicy',
    {
      statements: [new iam.PolicyStatement({
        actions: [
          'secretsmanager:CreateSecret',
          'secretsmanager:DeleteSecret',
          'secretsmanager:DescribeSecret',
          'secretsmanager:GetSecretValue',
          'secretsmanager:PutSecretValue',
        ],
        resources: [automationInboundWebhookSecretArn],
      })],
    },
  ));
  apiFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [
        's3:DeleteObject',
        's3:GetObject',
        's3:GetObjectAttributes',
        's3:GetObjectVersion',
        's3:GetObjectVersionTagging',
        's3:PutObject',
        's3:PutObjectVersionTagging',
      ],
      resources: [fileBucket.arnForObjects('workspaces/*')],
    }),
  );
  apiFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [
        's3:DeleteObjectVersion',
        's3:GetObject',
        's3:GetObjectVersion',
        's3:PutObject',
      ],
      resources: [workItemImportBucket.arnForObjects('work-item-imports/*')],
    }),
  );
  apiFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:PutObject'],
      resources: [auditExportBucket.arnForObjects('audit-exports/*')],
    }),
  );
  // A missing job must read as NoSuchKey, and the check S3 makes for a missing object carries
  // no `s3:prefix`, so this grant has no prefix condition; the bucket holds only audit exports.
  apiFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ['s3:ListBucket'],
      resources: [auditExportBucket.bucketArn],
    }),
  );
  // Owners grant and revoke system administrator access from the member screen (ADR 0067), and
  // the member list shows who is in the system administrator groups.
  apiFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [
        'cognito-idp:AdminAddUserToGroup',
        'cognito-idp:AdminCreateUser',
        'cognito-idp:AdminDeleteUser',
        'cognito-idp:AdminDeleteUserAttributes',
        'cognito-idp:AdminDisableUser',
        'cognito-idp:AdminEnableUser',
        'cognito-idp:AdminGetUser',
        'cognito-idp:AdminListGroupsForUser',
        'cognito-idp:AdminRemoveUserFromGroup',
        'cognito-idp:AdminResetUserPassword',
        'cognito-idp:AdminSetUserMFAPreference',
        'cognito-idp:AdminUserGlobalSignOut',
        'cognito-idp:AdminUpdateUserAttributes',
        'cognito-idp:DescribeIdentityProvider',
        'cognito-idp:DescribeUserPoolClient',
        'cognito-idp:GetUser',
        'cognito-idp:ListUsers',
        'cognito-idp:ListUsersInGroup',
      ],
      resources: [cognitoUserPoolArn],
    }),
  );

  new cloudwatch.Alarm(scope, 'ApiFunctionErrorAlarm', {
    alarmDescription:
      'Detects unhandled or infrastructure errors returned by the shared API Lambda.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: apiFunction.metric('Errors', {
      period: cdk.Duration.minutes(5),
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  new cloudwatch.Alarm(scope, 'ApiFunctionThrottleAlarm', {
    alarmDescription:
      'Detects shared API Lambda requests rejected by concurrency throttling.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: apiFunction.metricThrottles({
      period: cdk.Duration.minutes(5),
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  new cloudwatch.Alarm(scope, 'ApiFunctionLatencyAlarm', {
    alarmDescription:
      'Detects sustained p95 shared API Lambda latency above the operational budget.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 2,
    evaluationPeriods: 3,
    metric: apiFunction.metricDuration({
      period: cdk.Duration.minutes(5),
      statistic: 'p95',
    }),
    threshold: cdk.Duration.seconds(12).toMilliseconds(),
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  new cloudwatch.Alarm(scope, 'ApiApplicationServerErrorAlarm', {
    alarmDescription:
      'Detects API requests that the application completed with a server-error response.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: new cloudwatch.Metric({
      namespace: 'Mukuroji/API',
      metricName: 'ServerErrorCount',
      dimensionsMap: {
        Service: 'mukuroji-api',
      },
      period: cdk.Duration.minutes(5),
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  // AI alarms cost $0.10 each per month, so they exist only when AI is configured.
  const aiAlarmCondition = input.parameters.aiAssistanceAnyProviderConfigured;
  const aiMetricConfiguration = {
    namespace: 'Mukuroji/AIAssistance',
    dimensionsMap: {
      Service: 'mukuroji-ai-assistance',
    },
    period: cdk.Duration.minutes(5),
  };
  deployOnlyWhen(new cloudwatch.Alarm(scope, 'AiAssistanceProviderFailureAlarm', {
    alarmDescription:
      'Detects failed AI assistance provider attempts after durable attempt finalization.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: new cloudwatch.Metric({
      ...aiMetricConfiguration,
      metricName: 'ProviderFailureCount',
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  }), aiAlarmCondition);

  deployOnlyWhen(new cloudwatch.Alarm(scope, 'AiAssistanceProviderThrottleAlarm', {
    alarmDescription:
      'Detects repeated upstream AI provider throttling separately from local budget admission.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: new cloudwatch.Metric({
      ...aiMetricConfiguration,
      metricName: 'ProviderThrottledCount',
      statistic: 'Sum',
    }),
    threshold: 3,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  }), aiAlarmCondition);

  deployOnlyWhen(new cloudwatch.Alarm(scope, 'AiAssistanceInvalidOutputAlarm', {
    alarmDescription:
      'Detects AI provider responses rejected by the strict structured-output boundary.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: new cloudwatch.Metric({
      ...aiMetricConfiguration,
      metricName: 'ProviderInvalidOutputCount',
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  }), aiAlarmCondition);

  deployOnlyWhen(new cloudwatch.Alarm(scope, 'AiAssistanceProviderLatencyAlarm', {
    alarmDescription:
      'Detects sustained p95 AI provider latency above the generation budget.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 2,
    evaluationPeriods: 3,
    metric: new cloudwatch.Metric({
      ...aiMetricConfiguration,
      metricName: 'ProviderLatency',
      statistic: 'p95',
    }),
    threshold: cdk.Duration.seconds(12).toMilliseconds(),
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  }), aiAlarmCondition);

  deployOnlyWhen(new cloudwatch.Alarm(scope, 'AiAssistanceUsageUnavailableAlarm', {
    alarmDescription:
      'Detects provider attempts without complete token or cost accounting.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: new cloudwatch.Metric({
      ...aiMetricConfiguration,
      metricName: 'UsageUnavailableCount',
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  }), aiAlarmCondition);

  const apiAvailabilityFastBurnFiveMinuteAlarm = new cloudwatch.Alarm(
    scope,
    'ApiAvailabilityFastBurnFiveMinuteAlarm',
    {
      actionsEnabled: false,
      alarmDescription:
        'Detects a 14.4x API availability error-budget burn over five minutes.',
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      datapointsToAlarm: 1,
      evaluationPeriods: 1,
      metric: createApiAvailabilityErrorRatioMetric(cdk.Duration.minutes(5)),
      threshold: 0.0144,
      treatMissingData: cloudwatch.TreatMissingData.MISSING,
    },
  );
  const apiAvailabilityFastBurnOneHourAlarm = new cloudwatch.Alarm(
    scope,
    'ApiAvailabilityFastBurnOneHourAlarm',
    {
      actionsEnabled: false,
      alarmDescription:
        'Detects a 14.4x API availability error-budget burn over one hour.',
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      datapointsToAlarm: 1,
      evaluationPeriods: 1,
      metric: createApiAvailabilityErrorRatioMetric(cdk.Duration.hours(1)),
      threshold: 0.0144,
      treatMissingData: cloudwatch.TreatMissingData.MISSING,
    },
  );
  new cloudwatch.CompositeAlarm(scope, 'ApiAvailabilityFastBurnAlarm', {
    alarmDescription:
      'Pages when both API availability fast-burn windows exceed 14.4x.',
    alarmRule: cloudwatch.AlarmRule.allOf(
      apiAvailabilityFastBurnFiveMinuteAlarm,
      apiAvailabilityFastBurnOneHourAlarm,
    ),
  });

  return { apiFunction };
}

/**
 * Builds the API HTTP transports and realtime WebSocket runtime.
 *
 * @param scope Stack scope used directly to preserve existing construct paths.
 * @param input API runtime, shared stores, parameters, and Lambda build paths.
 * @returns Public API transports and the realtime WebSocket stage.
 */
export function buildApiTransportsAndRealtime(
  scope: cdk.Stack,
  input: ApiTransportsAndRealtimeInput,
): ApiTransportsAndRealtimeResources {
  const { apiFunction } = input.apiRuntime;
  const {
    enterpriseIdentityTable,
    projectDirectoryTable,
    realtimeSessionsTable,
    workItemsTable,
    workspaceAccessTable,
  } = input.dataStores;
  const {
    cognitoEnterpriseIdpName,
    cognitoUserPoolArn,
    cognitoUserPoolId,
    systemAdminGroups,
    apiAllowedOriginList,
    apiExposedHeaders,
  } = input.parameters;
  const {
    depsLockFilePath,
    projectRoot,
  } = input.lambdaBuildPaths;

  const httpApi = new apigatewayv2.HttpApi(scope, 'HttpApi', {
    description: 'HTTP API backed by the same bundled Hono Lambda as the Function URL.',
    corsPreflight: {
      allowOrigins: apiAllowedOriginList,
      allowMethods: [
        apigatewayv2.CorsHttpMethod.GET,
        apigatewayv2.CorsHttpMethod.POST,
        apigatewayv2.CorsHttpMethod.PUT,
        apigatewayv2.CorsHttpMethod.PATCH,
        apigatewayv2.CorsHttpMethod.DELETE,
        apigatewayv2.CorsHttpMethod.OPTIONS,
      ],
      allowHeaders: [
        'authorization',
        'content-type',
        'idempotency-key',
        'x-correlation-id',
        'x-request-id',
      ],
      exposeHeaders: apiExposedHeaders,
    },
  });
  new cloudwatch.Alarm(scope, 'ApiGatewayServerErrorAlarm', {
    alarmDescription:
      'Detects HTTP API responses that fail before or within the shared API integration.',
    comparisonOperator:
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    datapointsToAlarm: 1,
    evaluationPeriods: 1,
    metric: httpApi.metricServerError({
      period: cdk.Duration.minutes(5),
      statistic: 'Sum',
    }),
    threshold: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  const realtimeFunction = new lambdaNodejs.NodejsFunction(
    scope,
    'RealtimeHandlerFunction',
    {
      entry: resolveLambdaHandlerEntry(input.lambdaBuildPaths, 'realtime-handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      tracing: lambda.Tracing.ACTIVE,
      depsLockFilePath,
      projectRoot,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      description: 'Consumes one-time tickets and handles mukuroji WebSocket presence events.',
      bundling: {
        bundleAwsSDK: true,
        minify: true,
        sourceMap: true,
        target: 'node22',
      },
      environment: {
        COGNITO_ENTERPRISE_IDP_NAME: cognitoEnterpriseIdpName.valueAsString,
        COGNITO_USER_POOL_ID: cognitoUserPoolId,
        ENTERPRISE_IDENTITY_TABLE_NAME: enterpriseIdentityTable.tableName,
        PROJECT_DIRECTORY_TABLE_NAME: projectDirectoryTable.tableName,
        REALTIME_SESSIONS_TABLE_NAME: realtimeSessionsTable.tableName,
        REALTIME_SESSION_TTL_SECONDS: '3600',
        SYSTEM_ADMIN_GROUPS: systemAdminGroups.valueAsString,
        WORK_ITEMS_TABLE_NAME: workItemsTable.tableName,
        WORKSPACE_ACCESS_TABLE_NAME: workspaceAccessTable.tableName,
      },
    },
  );
  bindRuntimeControls(input.runtimeControls, realtimeFunction, 'realtime');
  const realtimeIntegration = new apigatewayv2Integrations.WebSocketLambdaIntegration(
    'RealtimeLambdaIntegration',
    realtimeFunction,
  );
  const realtimeWebSocketApi = new apigatewayv2.WebSocketApi(
    scope,
    'RealtimeWebSocketApi',
    {
      connectRouteOptions: { integration: realtimeIntegration },
      disconnectRouteOptions: { integration: realtimeIntegration },
      defaultRouteOptions: { integration: realtimeIntegration },
    },
  );
  const realtimeWebSocketStage = new apigatewayv2.WebSocketStage(
    scope,
    'RealtimeWebSocketStage',
    {
      webSocketApi: realtimeWebSocketApi,
      stageName: 'production',
      autoDeploy: true,
    },
  );

  realtimeSessionsTable.grants.readWriteData(realtimeFunction);
  projectDirectoryTable.grants.readData(realtimeFunction);
  realtimeFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:Query'],
    resources: [enterpriseIdentityTable.tableArn],
  }));
  workItemsTable.grants.readData(realtimeFunction);
  workspaceAccessTable.grants.readData(realtimeFunction);
  realtimeFunction.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [
        'cognito-idp:AdminListGroupsForUser',
        'cognito-idp:DescribeIdentityProvider',
      ],
      resources: [cognitoUserPoolArn],
    }),
  );
  realtimeWebSocketStage.grantManagementApiAccess(realtimeFunction);
  // The API posts Document change signals; the grant covers only this stage's @connections.
  realtimeWebSocketStage.grantManagementApiAccess(apiFunction);

  const workspaceAuditPseudonymSecret = bindApiRuntimeConfiguration(
    scope,
    input,
    apiFunction,
    httpApi,
    realtimeWebSocketStage,
  );
  const apiVersion = apiFunction.currentVersion;
  const apiLiveAlias = new lambda.Alias(scope, 'ApiLiveAlias', {
    aliasName: 'live',
    version: apiVersion,
  });
  new apigatewayv2.HttpRoute(httpApi, 'DefaultRoute', {
    httpApi,
    integration: new apigatewayv2Integrations.HttpLambdaIntegration(
      'SharedHonoHandlerIntegration',
      apiLiveAlias,
      {
        payloadFormatVersion: apigatewayv2.PayloadFormatVersion.VERSION_2_0,
        scopePermissionToRoute: false,
      },
    ),
    routeKey: apigatewayv2.HttpRouteKey.DEFAULT,
  });

  return {
    apiLiveAlias,
    httpApi,
    realtimeWebSocketStage,
    workspaceAuditPseudonymSecret,
  };
}
