/** Registers API runtime configuration quota and rollout tests. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from '@jest/globals';
import {
  API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID,
  COGNITO_USER_POOL_CLIENT_ID_VALUE,
  COGNITO_USER_POOL_ID_VALUE,
  WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID,
  synthesizedTemplate,
} from './test-support';

const API_FUNCTION_LOGICAL_ID = 'ApiFunctionCE271BD4';
const TENANT_EXPORT_BUCKET_LOGICAL_ID = 'TenantExportBucket06599E71';
const DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET_LOGICAL_ID =
  'DocumentPublicShareTokenSecret3151B43C';
const API_CONFIGURATION_ENVELOPE_HEADER =
  'mukuroji-api-runtime-configuration-v3\n';
const API_CONFIGURATION_SECRET_LIMIT_BYTES = 65_536;
const LAMBDA_ENVIRONMENT_LIMIT_BYTES = 4_096;
const CLOUDFORMATION_PARAMETER_LIMIT_BYTES = 4_096;

/**
 * Reads the shared API runtime-name declaration without importing another
 * workspace's TypeScript source into the NodeNext CDK compiler.
 *
 * @returns Canonical names extracted from the deliberately simple declaration.
 */
function readSharedApiRuntimeEnvironmentVariableNames(): string[] {
  const source = readFileSync(
    resolve(
      __dirname,
      '../../contracts/src/api-runtime-configuration.ts',
    ),
    'utf8',
  );
  const declaration = source.match(
    /Object\.freeze\(\[([\s\S]*?)\]\)/u,
  );
  if (!declaration?.[1]) {
    throw new Error('The shared API runtime-name declaration is invalid.');
  }
  const names = [...declaration[1].matchAll(
    /^\s*'([A-Z0-9_]+)',\s*$/gmu,
  )].map((match) => match[1]).filter((name) => name !== undefined);
  if (names.length === 0) {
    throw new Error('The shared API runtime-name declaration is empty.');
  }
  return names;
}

/**
 * Narrows an unknown value to a string-keyed record.
 *
 * @param value - Value to inspect.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Requires an unknown value to be a string-keyed record.
 *
 * @param value - Value to validate.
 * @param label - Diagnostic label used when validation fails.
 * @returns The validated record.
 */
function requireRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

/**
 * Requires one record property to contain another record.
 *
 * @param record - Parent record.
 * @param name - Property name to read.
 * @returns The validated child record.
 */
function requireRecordProperty(
  record: Readonly<Record<string, unknown>>,
  name: string,
): Record<string, unknown> {
  return requireRecord(record[name], name);
}

/**
 * Wraps an expected deployment-time source in Fn::Base64.
 *
 * @param value - Plain source value or intrinsic expression.
 * @returns The exact CloudFormation Base64 expression.
 */
function base64(value: unknown): Record<string, unknown> {
  return { 'Fn::Base64': value };
}

/**
 * Marks one encoded configuration source as a nested secret ARN.
 *
 * @param value - Secret resource Ref encoded for the line envelope.
 * @returns Expected nested-secret marker used only by this test.
 */
function nestedSecret(value: unknown): Record<string, unknown> {
  return { NestedSecret: base64(value) };
}

/**
 * Creates an exact CloudFormation Ref expression.
 *
 * @param logicalId - Parameter or resource logical identifier.
 * @returns The Ref expression.
 */
function ref(logicalId: string): Record<string, unknown> {
  return { Ref: logicalId };
}

/**
 * Creates an exact CloudFormation Fn::GetAtt expression.
 *
 * @param logicalId - Resource logical identifier.
 * @param attribute - Attribute name.
 * @returns The Fn::GetAtt expression.
 */
function getAtt(
  logicalId: string,
  attribute: string,
): Record<string, unknown> {
  return { 'Fn::GetAtt': [logicalId, attribute] };
}

/**
 * Creates an exact CloudFormation Fn::Join expression.
 *
 * @param delimiter - Join delimiter.
 * @param parts - Values concatenated by CloudFormation.
 * @returns The Fn::Join expression.
 */
function join(
  delimiter: string,
  parts: readonly unknown[],
): Record<string, unknown> {
  return { 'Fn::Join': [delimiter, parts] };
}

const expectedCoreConfiguration = {
  ALLOWED_ORIGINS: base64(ref('ApiAllowedOrigins')),
  AUTOMATION_INBOUND_WEBHOOK_BASE_URL: base64(
    getAtt('HttpApiF5A9A8A7', 'ApiEndpoint'),
  ),
  MUKUROJI_RUNTIME_CONTROL_APPCONFIG_APPLICATION_ID: base64(
    ref('RuntimeControlApplication'),
  ),
  MUKUROJI_RUNTIME_CONTROL_APPCONFIG_CONFIGURATION_PROFILE_ID: base64(
    ref('RuntimeControlConfigurationProfile'),
  ),
  MUKUROJI_RUNTIME_CONTROL_APPCONFIG_ENVIRONMENT_ID: base64(
    ref('RuntimeControlEnvironment'),
  ),
  MUKUROJI_RUNTIME_CONTROL_MAX_STALE_SECONDS: base64('60'),
  MUKUROJI_RUNTIME_CONTROL_MIN_POLL_INTERVAL_SECONDS: base64('15'),
  MUKUROJI_RUNTIME_CONTROL_SCOPE: base64('api'),
  REALTIME_WEBSOCKET_URL: base64(join('', [
    'wss://',
    ref('RealtimeWebSocketApiC99C6240'),
    '.execute-api.',
    ref('AWS::Region'),
    '.',
    ref('AWS::URLSuffix'),
    '/production',
  ])),
  WEBSOCKET_CALLBACK_ENDPOINT: base64(join('', [
    'https://',
    ref('RealtimeWebSocketApiC99C6240'),
    '.execute-api.',
    ref('AWS::Region'),
    '.',
    ref('AWS::URLSuffix'),
    '/production',
  ])),
};

const expectedIdentityConfiguration = {
  COGNITO_CLIENT_ID: base64(COGNITO_USER_POOL_CLIENT_ID_VALUE),
  COGNITO_ENTERPRISE_IDP_NAME: base64(ref('CognitoEnterpriseIdpName')),
  COGNITO_HOSTED_UI_DOMAIN: base64(ref('CognitoHostedUiDomain')),
  COGNITO_SSO_CLIENT_ID: base64(ref('CognitoSsoUserPoolClientId')),
  COGNITO_SSO_REDIRECT_URI: base64(ref('CognitoSsoRedirectUri')),
  COGNITO_USER_POOL_ID: base64(COGNITO_USER_POOL_ID_VALUE),
  SYSTEM_ADMIN_GROUPS: base64(ref('SystemAdminGroups')),
  MUKUROJI_WORKSPACE_DIRECTORY_ID: base64(ref('WorkspaceDirectoryId')),
};

const expectedDataConfiguration = {
  AI_ASSISTANCE_PROVIDER_CREDENTIAL_KMS_KEY_ID: base64(
    getAtt('DeveloperPlatformKeyCFFB4400', 'Arn'),
  ),
  ANALYTICS_SCHEDULE_INDEX_NAME: base64('ScheduleDueIndex'),
  ANALYTICS_TABLE_NAME: base64(ref('AnalyticsTable3F84C304')),
  AUDIT_EVENTS_TABLE_NAME: base64(ref('AuditEventsTable0723963E')),
  AUDIT_RETENTION_DAYS: base64(ref('AuditRetentionDays')),
  AUTOMATION_INBOUND_WEBHOOK_SECRET_PREFIX: base64(
    'mukuroji/automation-inbound-webhooks',
  ),
  AUTOMATION_TABLE_NAME: base64(ref('AutomationTableE3D67F0D')),
  AUTOMATION_WEBHOOK_SECRET_PREFIX: base64(
    'mukuroji/automation-webhooks',
  ),
  CALENDAR_CREDENTIAL_KMS_KEY_ID: base64(
    getAtt('DeveloperPlatformKeyCFFB4400', 'Arn'),
  ),
  COLLABORATION_TABLE_NAME: base64(
    ref('WorkItemCollaborationTableFDECF217'),
  ),
  CONNECTOR_RUNTIME_CONFIGURATION_SECRET_ARN: base64(
    ref('ConnectorRuntimeSecret7993B96D'),
  ),
  CUSTOMERS_TABLE_NAME: base64(ref('CustomersTableB554B793')),
  DEVELOPER_PLATFORM_CONNECTOR_KMS_KEY_ID: base64(
    getAtt('DeveloperPlatformKeyCFFB4400', 'Arn'),
  ),
  DEVELOPER_PLATFORM_LOOKUP_INDEX_NAME: base64('LookupKeyIndex'),
  DEVELOPER_PLATFORM_STATE_KMS_KEY_ID: base64(
    getAtt('DeveloperPlatformKeyCFFB4400', 'Arn'),
  ),
  DEVELOPER_PLATFORM_TABLE_NAME: base64(
    ref('DeveloperPlatformTable772E085C'),
  ),
  DEVELOPER_PLATFORM_WEBHOOK_KMS_KEY_ID: base64(
    getAtt('DeveloperPlatformKeyCFFB4400', 'Arn'),
  ),
  DOCUMENTS_TABLE_NAME: base64(ref('DocumentsTable7E808EE5')),
  ENTERPRISE_IDENTITY_TABLE_NAME: base64(
    ref('EnterpriseIdentityTable7491FB7A'),
  ),
  TEAM_ISSUE_EVENTS_TABLE_NAME: base64(
    ref('TeamIssueEventsTableDD2B0F96'),
  ),
  PROJECT_DIRECTORY_TABLE_NAME: base64(
    ref('ProjectDirectoryTable9ED01C01'),
  ),
  TENANT_ADMINISTRATION_TABLE_NAME: base64(
    ref('TenantAdministrationTable621D59EB'),
  ),
  WORKSPACE_ACCESS_TABLE_NAME: base64(ref('WorkspaceAccessTableD7C8D2C7')),
  WORKSPACE_SEARCH_TABLE_NAME: base64(
    ref('WorkspaceSearchTable2575AD6B'),
  ),
  WORK_ITEMS_TABLE_NAME: base64(ref('WorkItemsTableD3F1672B')),
};

const expectedWorkflowConfiguration = {
  AUDIT_EXPORT_BUCKET_NAME: base64(ref('AuditExportBucketC2429A66')),
  AUDIT_EXPORT_QUEUE_URL: base64(ref('AuditExportQueueD1DB7896')),
  DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET: nestedSecret(
    ref(DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET_LOGICAL_ID),
  ),
  ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET: base64(
    ref('EnterpriseIdentityTokenHashSecret'),
  ),
  ENTERPRISE_SSO_STATE_SECRET: base64(ref('EnterpriseSsoStateSecret')),
  FILE_BUCKET_NAME: base64(ref('FileBucketCDFCD6DE')),
  FILE_DOWNLOAD_URL_TTL_SECONDS: base64(
    ref('FileDownloadUrlTtlSeconds'),
  ),
  FILE_PROOFING_TABLE_NAME: base64(ref('FileProofingTable81DA272F')),
  FILE_RETENTION_DAYS: base64(ref('FileRetentionDays')),
  FILE_UPLOAD_URL_TTL_SECONDS: base64(ref('FileUploadUrlTtlSeconds')),
  FOCUS_TABLE_NAME: base64(ref('FocusTable8B0E7E68')),
  MUKUROJI_EDGE_ORIGIN_SECRET: base64(ref('EdgeOriginSecret')),
  MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY: nestedSecret(
    ref(WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID),
  ),
  NOTIFICATION_EMAIL_SENDER: base64(ref('NotificationEmailSender')),
  NOTIFICATION_REMINDER_DEFAULT_DAYS: base64(ref('NotificationReminderDefaultDays')),
  NOTIFICATIONS_STATUS_INDEX_NAME: base64('RecipientStatusIndex'),
  NOTIFICATIONS_TABLE_NAME: base64(ref('NotificationsTable76DCFC6C')),
  PUSH_SUBSCRIPTIONS_TABLE_NAME: base64(ref('PushSubscriptionsTable14F60E9C')),
  AGENT_RUNS_TABLE_NAME: base64(ref('AgentRunsTableB0DA56A7')),
  AGENT_ANALYTICS_EVENTS_STREAM_NAME: base64(ref('AgentAnalyticsEventsStream')),
  AGENT_ANALYTICS_RUNS_STREAM_NAME: base64(ref('AgentAnalyticsRunsStream')),
  AGENT_ANALYTICS_WORK_ITEMS_STREAM_NAME: base64(ref('AgentAnalyticsWorkItemsStream')),
  WEB_APP_ORIGINS: base64(
    join('', ['https://', getAtt('WebDistribution59C46482', 'DomainName')]),
  ),
  WEB_PUSH_VAPID_PUBLIC_KEY: base64(ref('WebPushVapidPublicKey')),
  CAPACITY_PLANNING_TABLE_NAME: base64(ref('CapacityPlanningTable0EECD517')),
  PLANNING_TABLE_NAME: base64(ref('PlanningTable2A0D4CC5')),
  REALTIME_SESSIONS_TABLE_NAME: base64(
    ref('RealtimeSessionsTable607096EB'),
  ),
  REQUEST_INTAKE_TABLE_NAME: base64(ref('RequestIntakeTable608708D4')),
  REQUEST_QUEUE_INDEX_NAME: base64('RequestQueueIndex'),
  REQUEST_RATE_LIMIT_PER_HOUR: base64(ref('RequestRateLimitPerHour')),
  REQUEST_TOKEN_HASH_SECRET: base64(ref('RequestTokenHashSecret')),
  SLACK_INGEST_QUEUE_URL: base64(ref('SlackIngestQueue0C5702B8')),
  TRIAGE_OWNER_ACTIVITY_INDEX_NAME: base64('triage-owner-activity-index'),
  TRIAGE_TEAM_ACTIVITY_INDEX_NAME: base64('triage-team-activity-index'),
  TRIAGE_WAKE_INDEX_NAME: base64('triage-wake-index'),
  WEBHOOK_DELIVERY_QUEUE_URL: base64(
    ref('WebhookDeliveryQueue2A244492'),
  ),
  WORK_ITEM_CONFIGURATION_TABLE_NAME: base64(
    ref('WorkItemConfigurationTable35E94558'),
  ),
  WORK_ITEM_IMPORT_BUCKET_NAME: base64(
    ref('WorkItemImportBucket14068778'),
  ),
  WORK_ITEM_IMPORT_QUEUE_URL: base64(ref('WorkItemImportQueueA2F07A30')),
};

/** Every canonical name in the single configuration secret. */
const expectedConfiguration = {
  ...expectedCoreConfiguration,
  ...expectedIdentityConfiguration,
  ...expectedDataConfiguration,
  ...expectedWorkflowConfiguration,
};

/**
 * Builds the exact transform-free line envelope for the configuration secret.
 *
 * @param configuration - Canonical names mapped to encoded value sources.
 * @returns Exact Fn::Join expression synthesized for SecretString.
 */
function createExpectedConfigurationEnvelope(
  configuration: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const entries = Object.entries(configuration).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0);
  const parts: unknown[] = [
    `${API_CONFIGURATION_ENVELOPE_HEADER}revision:`,
    base64(ref('ApiRuntimeConfigurationRevision')),
  ];
  for (const [name, candidate] of entries) {
    const nested = isRecord(candidate) &&
      Object.keys(candidate).length === 1 &&
      Object.hasOwn(candidate, 'NestedSecret')
      ? candidate.NestedSecret
      : undefined;
    if (name === 'ENTERPRISE_SSO_STATE_SECRET') {
      parts.push({
        'Fn::If': [
          'EnterpriseSsoConfigured',
          join('', [`\nvalue:${name}:`, candidate]),
          `\nvalue:${name}:`,
        ],
      });
      continue;
    }
    parts.push(
      `\n${nested === undefined ? 'value' : 'secret'}:${name}:`,
    );
    parts.push(nested ?? candidate);
  }
  parts.push('\n');
  return join('', parts);
}

/**
 * Resolves the largest supported string represented by an intrinsic expression.
 *
 * CloudFormation parameter references use their declared MaxLength when
 * available and otherwise fall back to the documented 4,096-byte
 * parameter-value maximum. Resource bounds intentionally exceed the service's
 * generated-name lengths where a smaller fixed bound is not encoded in this
 * stack.
 *
 * @param value - Literal or supported CloudFormation intrinsic.
 * @param parameters - Synthesized CloudFormation parameters.
 * @param resources - Synthesized CloudFormation resources.
 * @returns A conservative resolved string.
 */
function resolveMaximumString(
  value: unknown,
  parameters: Readonly<Record<string, unknown>>,
  resources: Readonly<Record<string, unknown>>,
): string {
  if (typeof value === 'string') {
    return value;
  }
  const expression = requireRecord(value, 'Configuration expression');
  if (Object.hasOwn(expression, 'Fn::Base64')) {
    if (Object.keys(expression).length !== 1) {
      throw new Error('Fn::Base64 must be the only property in its object.');
    }
    return Buffer.from(
      resolveMaximumString(
        expression['Fn::Base64'],
        parameters,
        resources,
      ),
      'utf8',
    ).toString('base64');
  }
  if (typeof expression.Ref === 'string') {
    const logicalId = expression.Ref;
    const pseudoParameterLengths: Readonly<Record<string, number>> = {
      'AWS::AccountId': 12,
      'AWS::Partition': 32,
      'AWS::Region': 32,
      'AWS::URLSuffix': 32,
    };
    const pseudoLength = pseudoParameterLengths[logicalId];
    if (pseudoLength !== undefined) {
      return 'X'.repeat(pseudoLength);
    }
    const parameter = parameters[logicalId];
    if (parameter !== undefined) {
      const definition = requireRecord(
        parameter,
        `Referenced parameter ${logicalId}`,
      );
      const maxLength = definition.MaxLength;
      if (maxLength !== undefined) {
        if (typeof maxLength !== 'number' ||
            !Number.isInteger(maxLength) ||
            maxLength < 0) {
          throw new Error(
            `Referenced parameter ${logicalId} has invalid MaxLength.`,
          );
        }
        return 'X'.repeat(maxLength);
      }
      if (definition.Type === 'Number') {
        // A Number parameter is a decimal literal; 32 digits bounds it.
        return 'X'.repeat(32);
      }
      return 'X'.repeat(CLOUDFORMATION_PARAMETER_LIMIT_BYTES);
    }
    const resource = requireRecord(
      resources[logicalId],
      `Referenced resource ${logicalId}`,
    );
    switch (resource.Type) {
      case 'AWS::DynamoDB::Table':
        return 'X'.repeat(255);
      case 'AWS::S3::Bucket':
        return 'X'.repeat(63);
      // A queue URL is https://sqs.<region>.amazonaws.com/<account>/<name of
      // at most 80 characters>; AppConfig and API Gateway IDs are short
      // generated identifiers. 512 bytes bounds each of them generously.
      case 'AWS::SQS::Queue':
      case 'AWS::AppConfig::Application':
      case 'AWS::AppConfig::ConfigurationProfile':
      case 'AWS::AppConfig::Environment':
      case 'AWS::ApiGatewayV2::Api':
        return 'X'.repeat(512);
      case 'AWS::SecretsManager::Secret':
        return 'X'.repeat(2_048);
      // Cognito user pool IDs are at most 55 characters and client IDs 128.
      case 'AWS::Cognito::UserPool':
        return 'X'.repeat(55);
      case 'AWS::Cognito::UserPoolClient':
        return 'X'.repeat(128);
      // Firehose stream names are at most 64 characters.
      case 'AWS::KinesisFirehose::DeliveryStream':
        return 'X'.repeat(64);
      default:
        throw new Error(
          `Unsupported Ref resource type ${String(resource.Type)} for ${logicalId}.`,
        );
    }
  }

  const getAttExpression = expression['Fn::GetAtt'];
  if (Array.isArray(getAttExpression) &&
      typeof getAttExpression[0] === 'string' &&
      typeof getAttExpression[1] === 'string') {
    const [logicalId, attribute] = getAttExpression;
    const resource = requireRecord(
      resources[logicalId],
      `GetAtt resource ${logicalId}`,
    );
    if (resource.Type === 'AWS::KMS::Key' && attribute === 'Arn') {
      return 'X'.repeat(2_048);
    }
    if (resource.Type === 'AWS::ApiGatewayV2::Api' &&
        attribute === 'ApiEndpoint') {
      return 'X'.repeat(512);
    }
    // A CloudFront domain name is a DNS name, at most 253 characters.
    if (resource.Type === 'AWS::CloudFront::Distribution' &&
        attribute === 'DomainName') {
      return 'X'.repeat(253);
    }
    throw new Error(
      `Unsupported Fn::GetAtt ${logicalId}.${attribute}.`,
    );
  }

  const conditional = expression['Fn::If'];
  if (Array.isArray(conditional) && conditional.length === 3) {
    return [conditional[1], conditional[2]]
      .map((branch) => resolveMaximumString(branch, parameters, resources))
      .sort((left, right) => Buffer.byteLength(right) - Buffer.byteLength(left))[0] ?? '';
  }
  const joinExpression = expression['Fn::Join'];
  if (Array.isArray(joinExpression) &&
      typeof joinExpression[0] === 'string' &&
      Array.isArray(joinExpression[1])) {
    return joinExpression[1]
      .map((part) => resolveMaximumString(part, parameters, resources))
      .join(joinExpression[0]);
  }

  throw new Error(
    `Unsupported configuration expression ${JSON.stringify(expression)}.`,
  );
}

/**
 * Resolves a revisioned configuration-secret name at its declared maximum.
 *
 * @param value - Secret Name expression.
 * @param parameters - Synthesized CloudFormation parameters.
 * @returns A maximum-length secret name.
 */
function resolveMaximumSecretName(
  value: unknown,
  parameters: Readonly<Record<string, unknown>>,
): string {
  if (typeof value === 'string') {
    return value;
  }
  const expression = requireRecord(value, 'Secret name expression');
  if (typeof expression.Ref === 'string') {
    const parameter = requireRecord(
      parameters[expression.Ref],
      `Secret-name parameter ${expression.Ref}`,
    );
    if (typeof parameter.MaxLength !== 'number') {
      throw new Error(`${expression.Ref} must declare MaxLength.`);
    }
    return 'X'.repeat(parameter.MaxLength);
  }
  const joinExpression = expression['Fn::Join'];
  if (Array.isArray(joinExpression) &&
      typeof joinExpression[0] === 'string' &&
      Array.isArray(joinExpression[1])) {
    return joinExpression[1]
      .map((part) => resolveMaximumSecretName(part, parameters))
      .join(joinExpression[0]);
  }
  throw new Error(
    `Unsupported secret name expression ${JSON.stringify(expression)}.`,
  );
}

/**
 * Resolves an API environment literal or Ref to a conservative size-budget value.
 *
 * @param value - Lambda environment value.
 * @param parameters - Synthesized CloudFormation parameters.
 * @param resources - Synthesized CloudFormation resources.
 * @returns A literal value or conservative referenced-resource value.
 */
function resolveApiEnvironmentValue(
  value: unknown,
  parameters: Readonly<Record<string, unknown>>,
  resources: Readonly<Record<string, unknown>>,
): string {
  if (typeof value === 'string') return value;
  const expression = requireRecord(value, 'API environment value');
  if (typeof expression.Ref !== 'string') {
    throw new Error('Every API environment value must Ref a deployment resource.');
  }
  if (expression.Ref === 'AWS::Region' ||
      parameters[expression.Ref] !== undefined) {
    return resolveMaximumString(value, parameters, resources);
  }
  if (expression.Ref === TENANT_EXPORT_BUCKET_LOGICAL_ID) {
    return 'tenant-export-bucket';
  }
  const referencedResource = requireRecord(
    resources[expression.Ref],
    `API environment resource ${expression.Ref}`,
  );
  if (referencedResource.Type === 'AWS::DynamoDB::Table') {
    return resolveMaximumString(value, parameters, resources);
  }
  if (referencedResource.Type === 'AWS::SQS::Queue') {
    // A queue Ref is its URL; generated queue names are at most 80 characters.
    return `https://sqs.${'X'.repeat(32)}.amazonaws.com/${'0'.repeat(12)}/${'X'.repeat(80)}`;
  }
  const secret = requireRecord(
    referencedResource,
    `API configuration secret ${expression.Ref}`,
  );
  if (secret.Type !== 'AWS::SecretsManager::Secret') {
    throw new Error(`${expression.Ref} is not a Secrets Manager secret.`);
  }
  const properties = requireRecordProperty(secret, 'Properties');
  // CloudFormation generates a name from the logical ID plus a random
  // suffix when none is declared; 256 bytes bounds it conservatively.
  const secretName = properties.Name === undefined
    ? 'X'.repeat(256)
    : resolveMaximumSecretName(properties.Name, parameters);
  return [
    'arn:',
    'X'.repeat(32),
    ':secretsmanager:',
    'X'.repeat(32),
    ':',
    '0'.repeat(12),
    ':secret:',
    secretName,
    '-',
    'X'.repeat(6),
  ].join('');
}

/**
 * Resolves the SSO condition while preserving all other deployment expressions.
 * @param value - Synthesized expression to inspect.
 * @param enabled - Whether SSO is configured for this deployment.
 * @returns The selected SSO branch with other intrinsics unchanged.
 */
function resolveSsoCondition(value: unknown, enabled: boolean): unknown {
  if (Array.isArray(value)) return value.map((entry) => resolveSsoCondition(entry, enabled));
  if (!isRecord(value)) return value;
  const conditional = value['Fn::If'];
  if (Array.isArray(conditional) && conditional[0] === 'EnterpriseSsoConfigured') {
    return resolveSsoCondition(conditional[enabled ? 1 : 2], enabled);
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, resolveSsoCondition(entry, enabled)]));
}

describe('API runtime configuration externalization', () => {
  test('writes disabled SSO as an empty direct value', () => {
    const template = requireRecord(synthesizedTemplate.toJSON(), 'CloudFormation template');
    const parameters = requireRecordProperty(template, 'Parameters');
    const resources = requireRecordProperty(template, 'Resources');
    const conditions = requireRecordProperty(template, 'Conditions');
    expect(conditions.EnterpriseSsoConfigured).toEqual({
      'Fn::Not': [{ 'Fn::Equals': [ref('EnterpriseSsoStateSecret'), ''] }],
    });
    const envelope = requireRecordProperty(
      requireRecord(resources[API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID], 'Configuration secret'), 'Properties',
    ).SecretString;
    const disabled = resolveMaximumString(resolveSsoCondition(envelope, false), parameters, resources);
    expect(disabled).toContain('\nvalue:ENTERPRISE_SSO_STATE_SECRET:\n');
    expect(disabled).not.toContain('\nsecret:ENTERPRISE_SSO_STATE_SECRET:');
    const enabled = resolveMaximumString(resolveSsoCondition(envelope, true), parameters, resources);
    expect(enabled).not.toContain('\nvalue:ENTERPRISE_SSO_STATE_SECRET:\n');
    expect(enabled).toMatch(/\nvalue:ENTERPRISE_SSO_STATE_SECRET:[A-Za-z0-9+/]+=*\n/);
    expect(enabled).not.toContain('\nsecret:ENTERPRISE_SSO_STATE_SECRET:');
  });

  test('maps every canonical runtime name to its exact deployment source', () => {
    const template = requireRecord(
      synthesizedTemplate.toJSON(),
      'CloudFormation template',
    );
    const resources = requireRecordProperty(template, 'Resources');

    const secret = requireRecord(
      resources[API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID],
      API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID,
    );
    expect(secret.Type).toBe('AWS::SecretsManager::Secret');
    expect(secret.UpdateReplacePolicy).toBe('Retain');
    expect(secret.DeletionPolicy).toBe('Retain');
    const properties = requireRecordProperty(secret, 'Properties');
    expect(properties.SecretString).toEqual(
      createExpectedConfigurationEnvelope(expectedConfiguration),
    );
    // A stable generated name: updating the revision changes the value in
    // place and never creates another retained secret.
    expect(properties.Name).toBeUndefined();

    const canonicalNames = Object.keys(expectedConfiguration);
    const sharedCanonicalNames =
      readSharedApiRuntimeEnvironmentVariableNames();
    expect(canonicalNames.sort()).toEqual(
      sharedCanonicalNames.sort(),
    );
    expect(new Set(canonicalNames).size).toBe(
      sharedCanonicalNames.length,
    );
  });

  test('keeps the conservatively resolved secret document below 64 KiB', () => {
    const template = requireRecord(
      synthesizedTemplate.toJSON(),
      'CloudFormation template',
    );
    const parameters = requireRecordProperty(template, 'Parameters');
    const resources = requireRecordProperty(template, 'Resources');

    const secret = requireRecord(
      resources[API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID],
      API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID,
    );
    const properties = requireRecordProperty(secret, 'Properties');
    const resolved = resolveMaximumString(
      properties.SecretString,
      parameters,
      resources,
    );
    expect(Buffer.byteLength(resolved, 'utf8'))
      .toBeLessThanOrEqual(API_CONFIGURATION_SECRET_LIMIT_BYTES);
  });

  test('uses declared parameter string bounds before the CloudFormation fallback', () => {
    const template = requireRecord(
      synthesizedTemplate.toJSON(),
      'CloudFormation template',
    );
    const parameters = requireRecordProperty(template, 'Parameters');
    const resources = requireRecordProperty(template, 'Resources');

    expect(resolveMaximumString(
      ref('ApiRuntimeConfigurationRevision'),
      parameters,
      resources,
    )).toHaveLength(32);
    expect(resolveMaximumString(
      ref('ApiAllowedOrigins'),
      parameters,
      resources,
    )).toHaveLength(2_048);
    expect(resolveMaximumString(
      ref('InitialOwnerEmail'),
      parameters,
      resources,
    )).toHaveLength(CLOUDFORMATION_PARAMETER_LIMIT_BYTES);
  });

  test('writes sensitive values only into secrets and keeps one stable secret per value', () => {
    const template = requireRecord(
      synthesizedTemplate.toJSON(),
      'CloudFormation template',
    );
    // Without a Transform there is no processed template, so NoEcho values
    // referenced inside the configuration envelope never reach a template.
    expect(template.Transform).toBeUndefined();
    const parameters = requireRecordProperty(template, 'Parameters');
    const resources = requireRecordProperty(template, 'Resources');
    for (const parameterLogicalId of [
      'EdgeOriginSecret',
      'EnterpriseIdentityTokenHashSecret',
      'EnterpriseSsoStateSecret',
      'RequestTokenHashSecret',
      'WorkspaceAuditPseudonymKey',
    ]) {
      const parameter = requireRecord(
        parameters[parameterLogicalId],
        parameterLogicalId,
      );
      expect(parameter.NoEcho).toBe(true);
      // The API function receives only secret ARNs, never a NoEcho value.
      expect(JSON.stringify(requireRecord(
        resources[API_FUNCTION_LOGICAL_ID],
        API_FUNCTION_LOGICAL_ID,
      ))).not.toContain(JSON.stringify(ref(parameterLogicalId)));
    }

    const auditSecret = requireRecord(
      resources[WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID],
      WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID,
    );
    expect(auditSecret.UpdateReplacePolicy).toBe('Retain');
    expect(auditSecret.DeletionPolicy).toBe('Retain');
    const auditProperties = requireRecordProperty(auditSecret, 'Properties');
    expect(auditProperties.SecretString).toEqual(ref('WorkspaceAuditPseudonymKey'));
    expect(auditProperties.Name).toBeUndefined();

    // Four API secrets plus one stable secret per NoEcho value a worker reads
    // (#494), none named after the configuration revision.
    // The optional GitHub App module adds the operator-filled App secret (ADR 0079).
    const secrets = Object.entries(resources)
      .filter(([, resource]) =>
        isRecord(resource) &&
        resource.Type === 'AWS::SecretsManager::Secret');
    expect(secrets.map(([logicalId]) => logicalId).sort()).toEqual([
      API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID,
      'ConnectorRuntimeSecret7993B96D',
      DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET_LOGICAL_ID,
      'EnterpriseIdentityTokenHashKeySecretB442F5F9',
      'GitHubAppSecret545D19D5',
      'RequestEmailWebhookKeySecretCA8DB054',
      'RequestTokenHashKeySecretCABB3465',
      WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID,
    ].sort());
    for (const [, resource] of secrets) {
      expect(JSON.stringify(requireRecord(resource, 'secret').Properties))
        .not.toContain('"Name"');
    }

    const apiPolicy = requireRecord(
      resources.ApiFunctionServiceRoleDefaultPolicy20A32B8D,
      'API default role policy',
    );
    const policyProperties = requireRecordProperty(apiPolicy, 'Properties');
    const policyDocument = requireRecordProperty(
      policyProperties,
      'PolicyDocument',
    );
    const statements = policyDocument.Statement;
    if (!Array.isArray(statements)) {
      throw new Error('API default role statements are invalid.');
    }
    const secretReadStatement = statements.find((statement) =>
      isRecord(statement) &&
      Array.isArray(statement.Action) &&
      statement.Action.includes('secretsmanager:GetSecretValue'));
    if (!isRecord(secretReadStatement)) {
      throw new Error('API secret-read statement is missing.');
    }
    expect(secretReadStatement.Resource).toEqual(expect.arrayContaining([
      ref(API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID),
      ref(WORKSPACE_AUDIT_PSEUDONYM_SECRET_LOGICAL_ID),
      ref(DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET_LOGICAL_ID),
    ]));
    // The API publishes content-free Document change signals to subscribed sockets.
    const manageConnectionsStatements = statements.filter((statement) =>
      isRecord(statement) &&
      statement.Action === 'execute-api:ManageConnections');
    expect(manageConnectionsStatements).toHaveLength(1);
    expect(JSON.stringify(manageConnectionsStatements[0])).toContain('RealtimeWebSocketApi');
  });

  test('publishes a revision-bound version and routes both transports through live', () => {
    const template = requireRecord(
      synthesizedTemplate.toJSON(),
      'CloudFormation template',
    );
    expect(template.Transform).toBeUndefined();
    const parameters = requireRecordProperty(template, 'Parameters');
    const resources = requireRecordProperty(template, 'Resources');
    const apiFunction = requireRecord(
      resources[API_FUNCTION_LOGICAL_ID],
      API_FUNCTION_LOGICAL_ID,
    );
    const functionProperties = requireRecordProperty(apiFunction, 'Properties');
    expect(functionProperties.FunctionName).toBe('Test-api');
    const environment = requireRecordProperty(functionProperties, 'Environment');
    const variables = requireRecordProperty(environment, 'Variables');
    expect(variables).toEqual({
      AI_ASSISTANCE_ALLOWED_MODEL_IDS: ref('AiBedrockModelId'),
      AI_ASSISTANCE_BEDROCK_REGION: ref('AWS::Region'),
      AI_ASSISTANCE_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD:
        ref('AiBedrockInputPricePerMillionTokensUsd'),
      AI_ASSISTANCE_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD:
        ref('AiBedrockOutputPricePerMillionTokensUsd'),
      AI_ASSISTANCE_DEFAULT_MODEL_ID: ref('AiBedrockModelId'),
      AI_ASSISTANCE_EXTERNAL_PROVIDERS: ref('AiExternalProviders'),
      AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE: '4',
      AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE: '4000000',
      AI_ASSISTANCE_TABLE_NAME: ref('WorkspaceSearchTable2575AD6B'),
      AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE: '32',
      AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE: '32000000',
      AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION: '1000000',
      GITHUB_APP_SECRET_ARN: ref('GitHubAppSecret545D19D5'),
      GITHUB_SYNC_QUEUE_URL: ref('GitHubSyncQueueC6099B0A'),
      MUKUROJI_APPLICATION_COMMIT_SHA: ref('ApplicationCommitSha'),
      MUKUROJI_API_RUNTIME_CONFIG_REVISION:
        ref('ApiRuntimeConfigurationRevision'),
      MUKUROJI_API_RUNTIME_CONFIG_SECRET_ARN:
        ref(API_RUNTIME_CONFIGURATION_SECRET_LOGICAL_ID),
      SOFTWARE_FACTORY: 'enabled',
      TENANT_EXPORT_BUCKET_NAME: ref(TENANT_EXPORT_BUCKET_LOGICAL_ID),
      TENANT_LIFECYCLE_OPERATIONS: 'enabled',
    });

    const resolvedVariables: Record<string, string> = {};
    for (const [name, value] of Object.entries(variables)) {
      resolvedVariables[name] = resolveApiEnvironmentValue(
        value,
        parameters,
        resources,
      );
    }
    expect(Buffer.byteLength(JSON.stringify(resolvedVariables), 'utf8'))
      .toBeLessThanOrEqual(LAMBDA_ENVIRONMENT_LIMIT_BYTES);

    const versionEntries = Object.entries(resources)
      .filter(([, resource]) =>
        isRecord(resource) &&
        resource.Type === 'AWS::Lambda::Version' &&
        isRecord(resource.Properties) &&
        isRecord(resource.Properties.FunctionName) &&
        resource.Properties.FunctionName.Ref === API_FUNCTION_LOGICAL_ID);
    expect(versionEntries).toHaveLength(1);
    const [versionLogicalId, version] = versionEntries[0] ?? [];
    if (typeof versionLogicalId !== 'string' || !isRecord(version)) {
      throw new Error('The API Lambda version was not synthesized.');
    }
    expect(requireRecordProperty(version, 'Properties').Description).toEqual(
      join(' ', [
        'API runtime configuration revision',
        ref('ApiRuntimeConfigurationRevision'),
        'application commit',
        ref('ApplicationCommitSha'),
        'tracing',
        ref('LambdaTracingMode'),
      ]),
    );

    const aliasEntries = Object.entries(resources)
      .filter(([, resource]) =>
        isRecord(resource) &&
        resource.Type === 'AWS::Lambda::Alias' &&
        isRecord(resource.Properties) &&
        resource.Properties.Name === 'live');
    expect(aliasEntries).toHaveLength(1);
    const [aliasLogicalId, alias] = aliasEntries[0] ?? [];
    if (typeof aliasLogicalId !== 'string' || !isRecord(alias)) {
      throw new Error('The live API alias was not synthesized.');
    }
    expect(requireRecordProperty(alias, 'Properties')).toEqual({
      FunctionName: ref(API_FUNCTION_LOGICAL_ID),
      FunctionVersion: getAtt(versionLogicalId, 'Version'),
      Name: 'live',
    });

    const integrations = Object.values(resources)
      .filter((resource) =>
        isRecord(resource) &&
        resource.Type === 'AWS::ApiGatewayV2::Integration' &&
        isRecord(resource.Properties) &&
        resource.Properties.IntegrationUri !== undefined);
    expect(integrations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        Properties: expect.objectContaining({
          IntegrationUri: ref(aliasLogicalId),
          PayloadFormatVersion: '2.0',
        }),
      }),
    ]));

    const functionUrls = Object.values(resources)
      .filter((resource) =>
        isRecord(resource) && resource.Type === 'AWS::Lambda::Url');
    expect(functionUrls).toEqual([]);
  });
});
