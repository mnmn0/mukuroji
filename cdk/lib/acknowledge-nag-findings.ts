import { CfnElement, Names, NestedStack, Stack, Validations } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import { createRestoreDrillCleanupWorkflowName } from './subsystems/restore-drill';

const secretPaths = [
  'ConnectorRuntimeSecret/Resource',
  'DocumentPublicShareTokenSecret/Resource',
  'EnterpriseIdentityTokenHashKeySecret/Resource',
  'GitHubAppSecret/Resource',
  'RequestEmailWebhookKeySecret/Resource',
  'RequestTokenHashKeySecret/Resource',
] as const;
const deadLetterQueuePaths = [
  'AiAssistanceObservabilityDlq/Resource',
  'ConnectorPollDlq/Resource',
  'CollaborationProjectionDlq/Resource',
  'AutomationEventDlq/Resource',
  'ScheduledJobsDlq/Resource',
  'RequestEmailIngestionDlq/Resource',
  'AuditExportDlq/Resource',
] as const;
const lambdaPaths = [
  'AiAssistanceObservabilityFunction/Resource',
  'FileBucketIncarnationMarkerFunction/Resource',
  'FileBucketIncarnationMarkerProvider/framework-onEvent/Resource',
  'CognitoClientContractFunction/Resource',
  'CognitoClientContractProvider/framework-onEvent/Resource',
  'ApiFunction/Resource',
  'AuditExportWorkerFunction/Resource',
  'WorkItemImportFunction/Resource',
  'RealtimeHandlerFunction/Resource',
  'CollaborationProjectionFunction/Resource',
  'AutomationEventFunction/Resource',
  'ScheduledJobsFunction/Resource',
  'RuntimeControlAlarmReadinessOnEventFunction/Resource',
  'RuntimeControlAlarmReadinessPollFunction/Resource',
  'WebhookDeliveryFunction/Resource',
  'ConnectorSyncFunction/Resource',
  'ConnectorPollFunction/Resource',
  'GitHubSyncFunction/Resource',
  'GitHubReconcileFunction/Resource',
  'RequestEmailIngestionFunction/Resource',
] as const;
const managedPolicyRolePaths = [
  'AiAssistanceObservabilityFunction/ServiceRole/Resource',
  'BucketNotificationsHandler050a0587b7544547bf325f094a3db834/Role/Resource',
  'FileBucketIncarnationMarkerFunction/ServiceRole/Resource',
  'FileBucketIncarnationMarkerProvider/framework-onEvent/ServiceRole/Resource',
  'CognitoClientContractFunction/ServiceRole/Resource',
  'CognitoClientContractProvider/framework-onEvent/ServiceRole/Resource',
  'ApiFunction/ServiceRole/Resource',
  'AuditExportWorkerFunction/ServiceRole/Resource',
  'WorkItemImportFunction/ServiceRole/Resource',
  'RealtimeHandlerFunction/ServiceRole/Resource',
  'CollaborationProjectionFunction/ServiceRole/Resource',
  'AutomationEventFunction/ServiceRole/Resource',
  'ScheduledJobsFunction/ServiceRole/Resource',
  'RuntimeControlAlarmReadinessOnEventFunction/ServiceRole/Resource',
  'RuntimeControlAlarmReadinessPollFunction/ServiceRole/Resource',
  'RuntimeControlAlarmReadinessProvider/framework-onEvent/ServiceRole/Resource',
  'RuntimeControlAlarmReadinessProvider/framework-isComplete/ServiceRole/Resource',
  'RuntimeControlAlarmReadinessProvider/framework-onTimeout/ServiceRole/Resource',
  'WebhookDeliveryFunction/ServiceRole/Resource',
  'ConnectorSyncFunction/ServiceRole/Resource',
  'ConnectorPollFunction/ServiceRole/Resource',
  'GitHubSyncFunction/ServiceRole/Resource',
  'GitHubReconcileFunction/ServiceRole/Resource',
  'RequestEmailIngestionFunction/ServiceRole/Resource',
  'AWS679f53fac002430cb0da5b7982bd2287/ServiceRole/Resource',
] as const;
const httpApiRoutePaths = [
  'HttpApi/DefaultRoute/Resource',
  'RealtimeWebSocketApi/$connect-Route/Resource',
  'RealtimeWebSocketApi/$disconnect-Route/Resource',
  'RealtimeWebSocketApi/$default-Route/Resource',
] as const;
const apiStagePaths = [
  'HttpApi/DefaultStage/Resource',
  'RealtimeWebSocketStage/Resource',
] as const;
const webDistributionPaths = [
  'WebDistribution/Resource',
] as const;
const userPoolPaths = [
  'UserPool/Resource',
] as const;
const waiterStateMachinePath = [
  'RuntimeControlAlarmReadinessProvider/waiter-state-machine/Resource',
] as const;
const iam5FindingScopePaths = new Map<string, readonly string[]>([
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:events:<AWS::Region>:<AWS::AccountId>:rule/DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*]',
    ['FileMalwareProtectionPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<FileBucketCDFCD6DE.Arn>/workspaces/*]',
    [
      'FileMalwareProtectionPolicy/Resource',
      'ApiFunction/ServiceRole/DefaultPolicy/Resource',
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantDataCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'RestoreDrillRunnerRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AgentAnalyticsBucket4C688700.Arn>/agent-analytics/*]',
    [
      'AgentAnalyticsDeliveryRole/DefaultPolicy/Resource',
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantDataCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AgentAnalyticsBucket4C688700.Arn>/agent-analytics-errors/*]',
    [
      'AgentAnalyticsDeliveryRole/DefaultPolicy/Resource',
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantDataCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AgentAnalyticsBucket4C688700.Arn>/athena-results/*]',
    [
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantDataCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<TenantExportBucket06599E71.Arn>/tenant-exports/*]',
    [
      'ApiFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AuditExportBucketC2429A66.Arn>/audit-exports/*]',
    [
      'ApiFunction/ServiceRole/DefaultPolicy/Resource',
      'AuditExportWorkerFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantDataCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AuditEventsTable0723963E.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'WorkItemImportFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
      'ConnectorSyncFunction/ServiceRole/DefaultPolicy/Resource',
      'NotificationScheduleJobPolicy/Resource',
      'AuditExportWorkerFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<NotificationsTable76DCFC6C.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AgentRunsTableB0DA56A7.Arn>/index/*]',
    ['ApiTableDataPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<ProjectDirectoryTable9ED01C01.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'WorkItemImportFunction/ServiceRole/DefaultPolicy/Resource',
      'RealtimeHandlerFunction/ServiceRole/DefaultPolicy/Resource',
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
      'ConnectorSyncFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<WorkItemsTableD3F1672B.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'WorkItemImportFunction/ServiceRole/DefaultPolicy/Resource',
      'RealtimeHandlerFunction/ServiceRole/DefaultPolicy/Resource',
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
      'ConnectorSyncFunction/ServiceRole/DefaultPolicy/Resource',
      'NotificationScheduleJobPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RealtimeSessionsTable607096EB.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'RealtimeHandlerFunction/ServiceRole/DefaultPolicy/Resource',
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<WorkItemImportBucket14068778.Arn>/work-item-imports/*]',
    [
      'ApiFunction/ServiceRole/DefaultPolicy/Resource',
      'WorkItemImportFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantExportCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantDataCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<AutomationTableE3D67F0D.Arn>/index/*]',
    [
      'ApiFeatureDataPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RequestIntakeTable608708D4.Arn>/index/*]',
    ['ApiFeatureDataPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-webhooks/*]',
    [
      'ApiAutomationWebhookSecretPolicy/Resource',
      'AutomationEventWebhookSecretPolicy/Resource',
      'AutomationScheduleWebhookSecretPolicy/Resource',
      'TenantSecretsCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-inbound-webhooks/*]',
    [
      'ApiAutomationInboundWebhookSecretPolicy/Resource',
      'AutomationScheduleInboundWebhookSecretCleanupPolicy/Resource',
      'TenantSecretsCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  // The multi-tenant sender reads only server-derived, recipient-hashed Slack destinations.
  // The trailing wildcard also covers the Secrets Manager ARN's generated suffix.
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-webhooks/*/slack/*]',
    ['SlackNotificationJobPolicy/Resource', 'ApiNotificationSlackDestinationSecretPolicy/Resource'],
  ],
  // Team and Project channel destinations (#399) live under the tenant's `slack-channel` subdirectory;
  // the API writes them for managers and the Slack job reads them.
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-webhooks/*/slack-channel/*]',
    ['SlackNotificationJobPolicy/Resource', 'ApiNotificationSlackDestinationSecretPolicy/Resource'],
  ],
  // SES authorizes the sending identity (the address or its domain). The statement's
  // ses:FromAddress condition pins every message to the configured NotificationEmailSender.
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:ses:<AWS::Region>:<AWS::AccountId>:identity/*]',
    ['EmailNotificationJobPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<DeveloperPlatformTable772E085C.Arn>/index/*]',
    [
      'WorkItemImportFunction/ServiceRole/DefaultPolicy/Resource',
      'ConnectorSyncFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<PlanningTable2A0D4CC5.Arn>/index/*]',
    [
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<FileProofingTable81DA272F.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
    ],
  ],
  // The API reads the Workspace Search title index (ADR 0037) through the table data grant.
  [
    'AwsSolutions-IAM5[Resource::<WorkspaceSearchTable2575AD6B.Arn>/index/*]',
    ['ApiTableDataPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<CustomersTableB554B793.Arn>/index/*]',
    [
      'ApiTableDataPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationScheduleJobPolicy/Resource',
      'NotificationScheduleJobPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:execute-api:<AWS::Region>:<AWS::AccountId>:<RealtimeWebSocketApiC99C6240>/production/*/@connections/*]',
    [
      'RealtimeHandlerFunction/ServiceRole/DefaultPolicy/Resource',
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::*]',
    [
      'CollaborationProjectionFunction/ServiceRole/DefaultPolicy/Resource',
      'AutomationEventFunction/ServiceRole/DefaultPolicy/Resource',
      'RuntimeControlAlarmReadinessPollFunction/ServiceRole/DefaultPolicy/Resource',
      'RuntimeControlAlarmMonitorPolicy/Resource',
      'TenantSecretsCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
      'TenantVerificationCapabilityFunction/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<FileBucketIncarnationMarkerFunctionBCDA95D8.Arn>:*]',
    [
      'FileBucketIncarnationMarkerProvider/framework-onEvent/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<CognitoClientContractFunction2E0ABB34.Arn>:*]',
    [
      'CognitoClientContractProvider/framework-onEvent/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessOnEventFunctionA25C5A0C.Arn>:*]',
    [
      'RuntimeControlAlarmReadinessProvider/framework-onEvent/ServiceRole/DefaultPolicy/Resource',
      'RuntimeControlAlarmReadinessProvider/framework-isComplete/ServiceRole/DefaultPolicy/Resource',
      'RuntimeControlAlarmReadinessProvider/framework-onTimeout/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessPollFunctionCD017060.Arn>:*]',
    [
      'RuntimeControlAlarmReadinessProvider/framework-onEvent/ServiceRole/DefaultPolicy/Resource',
      'RuntimeControlAlarmReadinessProvider/framework-isComplete/ServiceRole/DefaultPolicy/Resource',
      'RuntimeControlAlarmReadinessProvider/framework-onTimeout/ServiceRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessProviderframeworkisComplete30325ABD.Arn>:*]',
    ['RuntimeControlAlarmReadinessProvider/waiter-state-machine/Role/DefaultPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessProviderframeworkonTimeout38DF830E.Arn>:*]',
    ['RuntimeControlAlarmReadinessProvider/waiter-state-machine/Role/DefaultPolicy/Resource'],
  ],
  ...[
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<AuditEventsTable0723963E>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<FileProofingTable81DA272F>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<ProjectDirectoryTable9ED01C01>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<WorkItemsTableD3F1672B>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<WorkItemConfigurationTable35E94558>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<WorkspaceAccessTableD7C8D2C7>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<CustomersTableB554B793>/export/*]',
  ].map((id) => [
    id,
    ['RestoreDrillRunnerRole/DefaultPolicy/Resource'],
  ] as const),
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/mukuroji-restore-drill-*]',
    [
      'RestoreDrillRunnerRole/DefaultPolicy/Resource',
      'RestoreDrillCleanupRole/DefaultPolicy/Resource',
    ],
  ],
  ...[
    'AwsSolutions-IAM5[Resource::<RestoreDrillScratchBucketFA7353CB.Arn>/restore-drill/*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillScratchBucketFA7353CB.Arn>/workspaces/*]',
    'AwsSolutions-IAM5[Action::kms:GenerateDataKey*]',
    'AwsSolutions-IAM5[Action::kms:ReEncrypt*]',
  ].map((id) => [
    id,
    [
      'RestoreDrillRunnerRole/DefaultPolicy/Resource',
      'RestoreDrillCleanupRole/DefaultPolicy/Resource',
    ],
  ] as const),
  [
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/evidence/v1/runs/*/result.json]',
    [
      'RestoreDrillRunnerRole/DefaultPolicy/Resource',
      'RestoreDrillCleanupRole/DefaultPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/evidence/v1/runs/*/cleanup.json]',
    ['RestoreDrillCleanupRole/DefaultPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/approvals/v1/runs/*]',
    [
      'RestoreDrillCleanupRole/DefaultPolicy/Resource',
      'RestoreDrillCleanupApprovalPolicy/Resource',
    ],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RestoreDrillRunnerFunction5F951D72.Arn>:*]',
    ['RestoreDrillWorkflow/Role/DefaultPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RestoreDrillCleanupFunctionAB0B8AED.Arn>:*]',
    ['RestoreDrillCleanupWorkflow/Role/DefaultPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/evidence/v1/runs/*]',
    ['RestoreDrillCleanupApprovalPolicy/Resource'],
  ],
  [
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:states:<AWS::Region>:<AWS::AccountId>:execution:<RestoreDrillCleanupWorkflowBC990746.Name>:*]',
    ['RestoreDrillCleanupApprovalPolicy/Resource'],
  ],
]);

const acknowledgedFindings = [
  {
    id: 'AwsSolutions-SMG4',
    reason: 'These secrets are application configuration inputs; automatic rotation requires coordinated consumers and is not supported by the current deployment contract.',
    scopePaths: secretPaths,
  },
  {
    id: 'AwsSolutions-S1',
    reason: 'File uploads are private application data. Access is audited by the application and CloudTrail; adding an S3 server-log bucket would introduce a separate log lifecycle without improving the required audit trail.',
    scopePaths: ['FileBucket/Resource'],
  },
  {
    id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
    reason: 'The AWS-managed basic execution policy is attached by CDK to Lambda service roles, including framework-generated roles; replacing it would require duplicating AWS-managed logging permissions.',
    scopePaths: managedPolicyRolePaths,
  },
  {
    id: 'AwsSolutions-SQS3',
    reason: 'The reported queues are terminal dead-letter queues. Adding another dead-letter queue would create an unbounded failure chain instead of improving recovery.',
    scopePaths: deadLetterQueuePaths,
  },
  {
    id: 'AwsSolutions-L1',
    reason: 'The finding includes CDK framework-generated Lambda providers whose runtime is controlled by the library; application Lambda runtimes are pinned to the current supported Node.js runtime.',
    scopePaths: lambdaPaths,
  },
  {
    id: 'AwsSolutions-APIG4',
    reason: 'HTTP requests are authorized in the Hono application and WebSocket connection/message authorization is handled by the realtime Lambda integration rather than an API Gateway authorizer.',
    scopePaths: httpApiRoutePaths,
  },
  {
    id: 'AwsSolutions-APIG1',
    reason: 'API request and realtime event auditing is handled by application and CloudWatch logs; API Gateway access-log delivery is intentionally not enabled for these stages.',
    scopePaths: apiStagePaths,
  },
  {
    id: 'AwsSolutions-CFR1',
    reason: 'mukuroji is an internal single-Workspace tool. Every API call is authenticated by Cognito in the application, so a geo restriction would only block legitimate travelling users.',
    scopePaths: webDistributionPaths,
  },
  {
    id: 'AwsSolutions-COG2',
    reason: 'The stack-owned pool offers TOTP as optional so that a Workspace can choose. When the Workspace security policy requires MFA, the API makes a member without TOTP register an authenticator at sign-in before any Workspace access, and enterprise SSO keeps the identity provider MFA.',
    scopePaths: userPoolPaths,
  },
  {
    id: 'AwsSolutions-COG8',
    reason: 'The Plus feature plan adds a per-user monthly charge for threat protection that the internal-tool deployment does not justify. Essentials keeps the free tier; Cognito still throttles repeated failed sign-ins and the API limits authentication challenge attempts.',
    scopePaths: userPoolPaths,
  },
  {
    id: 'AwsSolutions-CFR2',
    reason: 'AWS WAF adds a fixed monthly cost that the internal-tool deployment does not justify. The API authenticates every request and applies its own rate limits.',
    scopePaths: webDistributionPaths,
  },
  {
    id: 'AwsSolutions-CFR3',
    reason: 'Standard CloudFront logs need a separate ACL-enabled log bucket. API requests are already logged by the API Lambda and audited in AuditEventsTable, and static asset requests carry no user data.',
    scopePaths: webDistributionPaths,
  },
  {
    id: 'AwsSolutions-CFR4',
    reason: 'Without the mukuroji:webDomainName context the distribution uses the default cloudfront.net certificate, whose viewer TLS policy CloudFront fixes. With a custom domain the distribution serves its ACM certificate with TLSv1.2_2021.',
    scopePaths: webDistributionPaths,
  },
  {
    id: 'AwsSolutions-S1',
    reason: 'The Web bucket only holds the public build output of the SPA and is read through CloudFront origin access control, so S3 server access logs would add no audit value.',
    scopePaths: ['WebBucket/Resource'],
  },
  {
    id: 'AwsSolutions-SF1',
    reason: 'This state machine is the CDK Provider waiter generated for a custom resource, not an application-owned workflow; its logging configuration is controlled by the CDK provider implementation.',
    scopePaths: waiterStateMachinePath,
  },
  {
    id: 'AwsSolutions-SF2',
    reason: 'This state machine is the CDK Provider waiter generated for a custom resource, not an application-owned workflow; its tracing configuration is controlled by the CDK provider implementation.',
    scopePaths: waiterStateMachinePath,
  },
  ...[
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:events:<AWS::Region>:<AWS::AccountId>:rule/DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*]',
    'AwsSolutions-IAM5[Resource::<FileBucketCDFCD6DE.Arn>/workspaces/*]',
    'AwsSolutions-IAM5[Resource::<AgentAnalyticsBucket4C688700.Arn>/agent-analytics/*]',
    'AwsSolutions-IAM5[Resource::<AgentAnalyticsBucket4C688700.Arn>/agent-analytics-errors/*]',
    'AwsSolutions-IAM5[Resource::<AgentAnalyticsBucket4C688700.Arn>/athena-results/*]',
    'AwsSolutions-IAM5[Resource::<TenantExportBucket06599E71.Arn>/tenant-exports/*]',
    'AwsSolutions-IAM5[Resource::<AuditExportBucketC2429A66.Arn>/audit-exports/*]',
    'AwsSolutions-IAM5[Resource::<AuditEventsTable0723963E.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<NotificationsTable76DCFC6C.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<AgentRunsTableB0DA56A7.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<ProjectDirectoryTable9ED01C01.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<WorkItemsTableD3F1672B.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<RealtimeSessionsTable607096EB.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<WorkItemImportBucket14068778.Arn>/work-item-imports/*]',
    'AwsSolutions-IAM5[Resource::<AutomationTableE3D67F0D.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<RequestIntakeTable608708D4.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-webhooks/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-inbound-webhooks/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-webhooks/*/slack/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:secretsmanager:<AWS::Region>:<AWS::AccountId>:secret:mukuroji/automation-webhooks/*/slack-channel/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:ses:<AWS::Region>:<AWS::AccountId>:identity/*]',
    'AwsSolutions-IAM5[Resource::<DeveloperPlatformTable772E085C.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<PlanningTable2A0D4CC5.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<FileProofingTable81DA272F.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<CustomersTableB554B793.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::<WorkspaceSearchTable2575AD6B.Arn>/index/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:execute-api:<AWS::Region>:<AWS::AccountId>:<RealtimeWebSocketApiC99C6240>/production/*/@connections/*]',
    'AwsSolutions-IAM5[Resource::*]',
    'AwsSolutions-IAM5[Resource::<FileBucketIncarnationMarkerFunctionBCDA95D8.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<CognitoClientContractFunction2E0ABB34.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessOnEventFunctionA25C5A0C.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessPollFunctionCD017060.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessProviderframeworkisComplete30325ABD.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<RuntimeControlAlarmReadinessProviderframeworkonTimeout38DF830E.Arn>:*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<AuditEventsTable0723963E>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<FileProofingTable81DA272F>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<ProjectDirectoryTable9ED01C01>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<WorkItemsTableD3F1672B>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<WorkItemConfigurationTable35E94558>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<WorkspaceAccessTableD7C8D2C7>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/<CustomersTableB554B793>/export/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:dynamodb:<AWS::Region>:<AWS::AccountId>:table/mukuroji-restore-drill-*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillScratchBucketFA7353CB.Arn>/restore-drill/*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillScratchBucketFA7353CB.Arn>/workspaces/*]',
    'AwsSolutions-IAM5[Action::kms:GenerateDataKey*]',
    'AwsSolutions-IAM5[Action::kms:ReEncrypt*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/evidence/v1/runs/*/result.json]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/evidence/v1/runs/*/cleanup.json]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/approvals/v1/runs/*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillRunnerFunction5F951D72.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillCleanupFunctionAB0B8AED.Arn>:*]',
    'AwsSolutions-IAM5[Resource::<RestoreDrillEvidenceBucketE764D707.Arn>/evidence/v1/runs/*]',
    'AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:states:<AWS::Region>:<AWS::AccountId>:execution:<RestoreDrillCleanupWorkflowBC990746.Name>:*]',
  ].map((id) => ({
    id,
    reason: 'The wildcard is constrained to a reviewed S3 prefix, DynamoDB index/export or reserved restore-table namespace, Step Functions execution namespace, Secrets Manager namespace, SES sending identity pinned by ses:FromAddress, API Gateway connection, GuardDuty rule, CDK provider resource, KMS grant action family, or CloudWatch DescribeAlarms action.',
    scopePaths: iam5FindingScopePaths.get(id),
  })),
] as const;

/**
 * Acknowledges the current, reviewed AwsSolutions findings for the stack.
 *
 * New findings remain unacknowledged and therefore continue to fail synthesis.
 * Paths of optional modules that the stack does not create are skipped: an absent
 * construct has no finding to acknowledge, and a mistyped path still leaves its
 * finding unacknowledged.
 */
export function acknowledgeKnownNagFindings(stack: Stack): void {
  const restoreDrillDeployed = findConstruct(stack, 'RestoreDrillWorkflow') !== undefined;
  const rootElementIds = collectRootElementIds(stack);
  for (const finding of acknowledgedFindings) {
    const id = `AwsSolutions::${finding.id}`;
    const declaredScopePaths: readonly string[] | undefined =
      'scopePaths' in finding ? finding.scopePaths : undefined;
    // The restore drill is optional. Its acknowledgements apply only when it is deployed, while
    // every other scope path must still exist.
    const scopePaths = declaredScopePaths?.filter((path) =>
      restoreDrillDeployed || !path.startsWith('RestoreDrill'));
    if (scopePaths?.length === 0) continue;
    const scopes: IConstruct[] = scopePaths
      ? scopePaths.flatMap((path: string) => findConstruct(stack, path) ?? [])
      : [stack];

    for (const scope of scopes) {
      if (finding.id.includes('[')) {
        // CDK 2.261.0 rejects nested `::` delimiters in Validations.acknowledge,
        // while cdk-nag uses them in granular finding IDs such as Resource::.
        scope.node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, {
          [Stack.of(scope) === stack ? id : toNestedFindingId(id, rootElementIds)]: finding.reason,
        });
        continue;
      }

      Validations.of(scope).acknowledge({ ...finding, id });
    }
  }

  if (!restoreDrillDeployed) return;
  const cleanupExecutionFinding =
    'AwsSolutions::AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:' +
    'states:<AWS::Region>:<AWS::AccountId>:execution:' +
    `${createRestoreDrillCleanupWorkflowName(stack)}:restore-cleanup-*]`;
  const cleanupRolePolicy = findConstruct(
    stack,
    'RestoreDrillCleanupRole/DefaultPolicy/Resource',
  );
  cleanupRolePolicy?.node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, {
    [cleanupExecutionFinding]:
      'The wildcard is restricted to approval-gated execution names on the one exact cleanup state machine.',
  });
}

/**
 * Finds a construct by its path below the stack or below one of its optional-module stacks.
 *
 * Optional modules live in nested stacks (ADR 0141), so a path is looked up first in the
 * root stack and then in each nested stack directly below it.
 *
 * @param stack - Stack that owns the construct or its optional-module stack.
 * @param relativePath - Construct path relative to the stack that holds it.
 * @returns The construct, or `undefined` when an optional module did not create it.
 */
function findConstruct(stack: Stack, relativePath: string): IConstruct | undefined {
  const moduleStacks = stack.node.children.filter((child) => NestedStack.isNestedStack(child));
  for (const owner of [stack, ...moduleStacks]) {
    const found = findConstructBelow(owner, relativePath);
    if (found) return found;
  }

  return undefined;
}

/**
 * Follows a construct path below one stack.
 *
 * @param owner - Stack or nested stack to start from.
 * @param relativePath - Construct path relative to `owner`.
 * @returns The construct, or `undefined` when a segment is missing.
 */
function findConstructBelow(owner: IConstruct, relativePath: string): IConstruct | undefined {
  let current: IConstruct | undefined = owner;

  for (const segment of relativePath.split('/')) {
    current = current.node.tryFindChild(segment);
    if (!current) return undefined;
  }

  return current;
}

/**
 * Maps each CloudFormation logical ID of the root stack to the construct's unique ID.
 *
 * @param stack - Root stack.
 * @returns Unique construct ID keyed by logical ID.
 */
function collectRootElementIds(stack: Stack): ReadonlyMap<string, string> {
  const ids = new Map<string, string>();
  for (const construct of stack.node.findAll()) {
    if (!CfnElement.isCfnElement(construct) || Stack.of(construct) !== stack) continue;
    ids.set(stack.getLogicalId(construct), Names.nodeUniqueId(construct.node));
  }

  return ids;
}

/**
 * Rewrites a reviewed finding ID for a resource that now sits in an optional-module stack.
 *
 * Inside a nested stack, a reference to a root-stack resource becomes a nested-stack parameter
 * that CDK names `referenceto<unique ID><attribute>`, so cdk-nag reports `<RootLogicalId.Arn>`
 * as `<referencetoUniqueIdArn>` and `<RootLogicalId>` as `<referencetoUniqueIdRef>`. The
 * reviewed wildcard stays the same; only the name of the referenced value changes.
 *
 * @param id - Finding ID written against root-stack logical IDs.
 * @param rootElementIds - Unique construct IDs keyed by root-stack logical ID.
 * @returns The finding ID as cdk-nag reports it inside the nested stack.
 */
function toNestedFindingId(id: string, rootElementIds: ReadonlyMap<string, string>): string {
  return id.replace(/<([A-Za-z0-9]+)(?:\.([A-Za-z0-9]+))?>/gu, (whole, logicalId: string, attribute?: string) => {
    const uniqueId = rootElementIds.get(logicalId);
    return uniqueId === undefined ? whole : `<referenceto${uniqueId}${attribute ?? 'Ref'}>`;
  });
}
