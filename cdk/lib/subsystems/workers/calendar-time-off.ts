import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { ScheduledJobGrant } from './scheduled-jobs';
import type { ScheduleWorkerInput } from './schedules';

/** Name pattern of the operator-created Outlook calendar secret; Secrets Manager adds six characters. */
export const OUTLOOK_CALENDAR_SECRET_RESOURCE_NAME = 'mukuroji/outlook-calendar-??????';

/**
 * Returns the ARN pattern of the operator-created Outlook calendar secret (ADR 0135).
 *
 * @param scope - Stack whose account and region the secret is in.
 * @returns The secret ARN pattern.
 */
export function outlookCalendarSecretArn(scope: cdk.Stack): string {
  return scope.formatArn({
    service: 'secretsmanager',
    resource: 'secret',
    resourceName: OUTLOOK_CALENDAR_SECRET_RESOURCE_NAME,
    arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
  });
}

/** Name pattern of the operator-created Google Calendar OAuth client secret. */
export const GOOGLE_CALENDAR_SECRET_RESOURCE_NAME = 'mukuroji/google-calendar-??????';

/**
 * Returns the ARN pattern of the operator-created Google Calendar OAuth client secret (ADR 0135).
 *
 * @param scope - Stack whose account and region the secret is in.
 * @returns The secret ARN pattern.
 */
export function googleCalendarSecretArn(scope: cdk.Stack): string {
  return scope.formatArn({
    service: 'secretsmanager',
    resource: 'secret',
    resourceName: GOOGLE_CALENDAR_SECRET_RESOURCE_NAME,
    arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
  });
}

/** KMS encryption context that members' calendar refresh tokens are bound to. */
export const CALENDAR_CREDENTIAL_KMS_CONDITIONS = {
  StringEquals: {
    'kms:EncryptionContext:mukuroji:purpose': 'calendar-credential',
    'kms:EncryptionContext:mukuroji:service': 'capacity-planning',
  },
};

/**
 * Defines the three-hourly job that reads members' Outlook and Google calendars as time off (ADR 0135).
 *
 * Until an operator creates the `mukuroji/outlook-calendar` or `mukuroji/google-calendar` secret
 * the job reads nothing. It decrypts members' Google refresh tokens but never encrypts one. It
 * reads the tenant state to stop for a closing Workspace, lists its members for their mail addresses, writes only the member time-off rows of
 * the capacity planning table, and reaches Microsoft over the Lambda's default internet access.
 *
 * @param scope - Stack scope for the secret ARN.
 * @param input - Shared data stores and parameters.
 * @returns Environment and grants the job adds to the scheduled-jobs Lambda.
 */
export function defineCalendarTimeOffRefreshJob(scope: cdk.Stack, input: ScheduleWorkerInput): ScheduledJobGrant {
  const { capacityPlanningTable, developerPlatformKey, tenantAdministrationTable, workspaceAccessTable } = input.dataStores;

  return {
    id: 'CalendarTimeOffRefresh',
    runtimeScope: 'notification-schedule',
    // The role already holds ten managed policies with every optional module on, and its inline
    // policy is near its quota, so the statements join the small Triage schedule policy.
    policy: { sharedWith: 'TriageSchedule' },
    environment: {
      CAPACITY_PLANNING_TABLE_NAME: capacityPlanningTable.tableName,
      CALENDAR_CREDENTIAL_KMS_KEY_ID: developerPlatformKey.keyArn,
      TENANT_ADMINISTRATION_TABLE_NAME: tenantAdministrationTable.tableName,
      WORKSPACE_ACCESS_TABLE_NAME: workspaceAccessTable.tableName,
    },
    grant: (grantee) => {
      grantee.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [workspaceAccessTable.tableArn],
      }));
      // The run stops for a closing or closed Workspace.
      grantee.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [tenantAdministrationTable.tableArn],
      }));
      // Query lists the member time-off rows to read the stalest members first.
      grantee.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
        resources: [capacityPlanningTable.tableArn],
      }));
      grantee.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [outlookCalendarSecretArn(scope), googleCalendarSecretArn(scope)],
      }));
      grantee.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [developerPlatformKey.keyArn],
        conditions: CALENDAR_CREDENTIAL_KMS_CONDITIONS,
      }));
    },
  };
}
