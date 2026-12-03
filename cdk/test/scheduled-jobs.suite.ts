/** Registers tests for the one Lambda that runs every periodic job. */
import { expect, test } from '@jest/globals';
import { Match } from 'aws-cdk-lib/assertions';
import {
  expectQueueRequiresSsl,
  findScheduledJobsFunctionLogicalId,
  synthesizedTemplate,
} from './test-support';

const scheduledJobIds = [
  'AutomationSchedule',
  'TriageSchedule',
  'AgentRunTriage',
  'SlackNotification',
  'EmailNotification',
  'PushNotification',
  'AnalyticsSchedule',
  'NotificationSchedule',
];

test('runs every periodic job from one Lambda on one every-minute rule', () => {
  const template = synthesizedTemplate;
  const functionLogicalId = findScheduledJobsFunctionLogicalId(template);
  const rules = Object.values(template.findResources('AWS::Events::Rule'))
    .filter((rule) => JSON.stringify(rule).includes(functionLogicalId));

  expect(rules).toHaveLength(1);
  expect(rules[0]?.Properties).toMatchObject({
    ScheduleExpression: 'rate(1 minute)',
    State: 'ENABLED',
  });
  for (const removedRule of [
    'AutomationScheduleRule',
    'AnalyticsScheduleRule',
    'NotificationScheduleRule',
    'SlackNotificationSchedule',
    'TriageScheduleRule',
    'AgentRunTriageRule',
  ]) {
    expect(Object.keys(template.findResources('AWS::Events::Rule'))
      .some((logicalId) => logicalId.startsWith(removedRule))).toBe(false);
  }
});

test('retries jobs in the handler, not the Lambda, and keeps failures in a retained DLQ', () => {
  const template = synthesizedTemplate;
  const functionLogicalId = findScheduledJobsFunctionLogicalId(template);

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    MemorySize: 1024,
    Timeout: 900,
    TracingConfig: { Mode: { Ref: 'LambdaTracingMode' } },
    Environment: { Variables: Match.objectLike({ MUKUROJI_RUNTIME_ROLE: 'scheduled-jobs-worker' }) },
  });
  template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
    FunctionName: { Ref: functionLogicalId },
    MaximumRetryAttempts: 0,
    DestinationConfig: {
      OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ScheduledJobsDlq'), 'Arn'] } },
    },
  });
  const [, dlq] = Object.entries(template.findResources('AWS::SQS::Queue'))
    .find(([logicalId]) => logicalId.startsWith('ScheduledJobsDlq')) ?? [];
  expect(dlq).toMatchObject({
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: { MessageRetentionPeriod: 14 * 24 * 60 * 60, SqsManagedSseEnabled: true },
  });
  expectQueueRequiresSsl(template, 'ScheduledJobsDlq');
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    MetricName: 'ApproximateNumberOfMessagesVisible',
    Namespace: 'AWS/SQS',
    Dimensions: [{
      Name: 'QueueName',
      Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ScheduledJobsDlq'), 'QueueName'] },
    }],
    Threshold: 1,
  });
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    MetricName: 'DestinationDeliveryFailures',
    Namespace: 'AWS/Lambda',
    Dimensions: [{ Name: 'FunctionName', Value: { Ref: functionLogicalId } }],
    Threshold: 1,
  });
  template.hasOutput('ScheduledJobsFunctionName', {});
  template.hasOutput('ScheduledJobsDlqUrl', {});
});

test('keeps each job in its own policy on the shared role, in place before the first run', () => {
  const template = synthesizedTemplate;
  const functionLogicalId = findScheduledJobsFunctionLogicalId(template);
  const scheduledJobsFunction = template.toJSON().Resources[functionLogicalId];
  const roleLogicalId: unknown = scheduledJobsFunction.Properties.Role['Fn::GetAtt'][0];
  const policies = template.findResources('AWS::IAM::Policy');
  const managedPolicies = template.findResources('AWS::IAM::ManagedPolicy');

  for (const jobId of scheduledJobIds) {
    const entry = Object.entries(managedPolicies)
      .find(([logicalId]) => logicalId.startsWith(`${jobId}JobPolicy`));
    expect(entry?.[1].Properties.Roles).toEqual([{ Ref: roleLogicalId }]);
    expect(scheduledJobsFunction.DependsOn).toContain(entry?.[0]);
  }
  // Automation keeps its narrowly scoped secret and transaction policies.
  for (const policyPrefix of [
    'AutomationScheduleTransactWritePolicy',
    'AutomationScheduleWebhookSecretPolicy',
    'AutomationScheduleInboundWebhookSecretCleanupPolicy',
  ]) {
    const entry = Object.entries(policies).find(([logicalId]) => logicalId.startsWith(policyPrefix));
    expect(entry?.[1].Properties.Roles).toEqual([{ Ref: roleLogicalId }]);
    expect(scheduledJobsFunction.DependsOn).toContain(entry?.[0]);
  }
});

test('grants the jobs through the role only, never through table resource policies', () => {
  const template = synthesizedTemplate;
  const functionLogicalId = findScheduledJobsFunctionLogicalId(template);
  const roleLogicalId: unknown =
    template.toJSON().Resources[functionLogicalId].Properties.Role['Fn::GetAtt'][0];
  const tablesTrustingRole = Object.entries(template.findResources('AWS::DynamoDB::Table'))
    .filter(([, table]) =>
      JSON.stringify(table.Properties?.ResourcePolicy ?? {}).includes(String(roleLogicalId)))
    .map(([logicalId]) => logicalId);

  expect(tablesTrustingRole).toEqual([]);
});

test('lets the national holiday sync write only its shared tenant administration row', () => {
  const template = synthesizedTemplate;

  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: {
      Statement: Match.arrayWith([Match.objectLike({
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        Condition: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['system#public-holidays'] },
        },
        Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^TenantAdministrationTable'), 'Arn'] },
      })]),
    },
  });
});

test('lets the calendar time-off job list, read, and write its capacity planning rows and decrypt Google tokens', () => {
  const template = synthesizedTemplate;

  template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
    PolicyDocument: {
      Statement: Match.arrayWith([Match.objectLike({
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
        Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^CapacityPlanningTable'), 'Arn'] },
      })]),
    },
  });
  // The job decrypts members' Google refresh tokens under their own context and never seals one.
  template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
    PolicyDocument: {
      Statement: Match.arrayWith([Match.objectLike({
        Action: 'kms:Decrypt',
        Condition: {
          StringEquals: {
            'kms:EncryptionContext:mukuroji:purpose': 'calendar-credential',
            'kms:EncryptionContext:mukuroji:service': 'capacity-planning',
          },
        },
        Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^DeveloperPlatformKey'), 'Arn'] },
      })]),
    },
  });
});

test('lets the notification schedule read Team workload and calendar time off for overload alerts', () => {
  const template = synthesizedTemplate;
  // CDK merges statements with the same actions, so the table may share one with other tables.
  const statements = Object.entries(template.findResources('AWS::IAM::ManagedPolicy'))
    .filter(([logicalId]) => logicalId.startsWith('NotificationScheduleJobPolicy'))
    .flatMap(([, policy]): unknown[] => policy.Properties.PolicyDocument.Statement);
  const capacityTableActions = statements.flatMap((statement): unknown[] => {
    if (typeof statement !== 'object' || statement === null || !('Resource' in statement) || !('Action' in statement)) return [];
    if (!JSON.stringify(statement.Resource).includes('"CapacityPlanningTable')) return [];
    return [statement.Action].flat();
  });

  expect(statements.length).toBeGreaterThan(0);
  expect([...new Set(capacityTableActions)].sort()).toEqual(['dynamodb:GetItem', 'dynamodb:Query']);
});

test('lets the Inbox digest job find due members through its sparse index only', () => {
  const template = synthesizedTemplate;
  const functionLogicalId = findScheduledJobsFunctionLogicalId(template);
  const roleLogicalId: unknown =
    template.toJSON().Resources[functionLogicalId].Properties.Role['Fn::GetAtt'][0];
  // The role already holds ten managed policies, so the job's statements are inline.
  const statements = Object.values(template.findResources('AWS::IAM::Policy'))
    .filter((policy) => JSON.stringify(policy.Properties.Roles) === JSON.stringify([{ Ref: roleLogicalId }]))
    .flatMap((policy): unknown[] => policy.Properties.PolicyDocument.Statement);

  expect(JSON.stringify(statements)).toContain('/index/InboxDigestDueIndex');
  expect(statements).toContainEqual(expect.objectContaining({
    Action: 'dynamodb:DeleteItem',
    Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['SYSTEM#INBOX_DIGEST'] } },
    Resource: { 'Fn::GetAtt': [expect.stringMatching(/^PlanningTable/u), 'Arn'] },
  }));
  expect(Object.keys(template.findResources('AWS::IAM::ManagedPolicy'))
    .some((logicalId) => logicalId.startsWith('InboxDigestJobPolicy'))).toBe(false);
  // Every job on the shared role, through inline and managed policies, adds to what the role may
  // do on the notifications table itself; the whole set is pinned so no other action slips in.
  const roleStatements = [
    ...statements,
    ...Object.values(template.findResources('AWS::IAM::ManagedPolicy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles ?? []).includes(JSON.stringify({ Ref: roleLogicalId })))
      .flatMap((policy): unknown[] => policy.Properties.PolicyDocument.Statement),
  ];
  expect(roleStatements.length).toBeGreaterThan(statements.length);
  const notificationsTableActions = roleStatements
    .flatMap((statement): unknown[] => {
      if (typeof statement !== 'object' || statement === null || !('Resource' in statement) || !('Action' in statement)) return [];
      const resources: unknown[] = Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
      const onTable = resources.some((resource) => /^\{"Fn::GetAtt":\["NotificationsTable[0-9A-F]+","Arn"\]\}$/u.test(JSON.stringify(resource)));
      if (!onTable) return [];
      return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    });
  expect([...new Set(notificationsTableActions)].sort()).toEqual([
    'dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem',
  ]);
  template.hasResourceProperties('AWS::Lambda::Function', {
    Environment: {
      Variables: Match.objectLike({
        INBOX_DIGEST_WORKER_ENABLED: { Ref: 'InboxDigestDeliveryEnabled' },
      }),
    },
  });
  expect(template.toJSON().Parameters.InboxDigestDeliveryEnabled).toMatchObject({
    Default: 'true',
    AllowedValues: ['true', 'false'],
  });
});
