import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { FileStorageResources } from '../file-storage';
import type { ScheduledJobGrant } from './scheduled-jobs';

/** Inputs required by the scan verdict job. */
export interface FileScanResultInput {
  /** File bucket and table whose uploads the job marks. */
  readonly fileStorage: FileStorageResources;
}

/** Resources that carry malware scan verdicts of the file bucket to the application. */
export type FileScanResultResources = {
  /** Queue EventBridge fills with clean scan verdicts. */
  readonly scanResultQueue: sqs.Queue;
  /** Dead-letter queue for verdicts the job could not handle. */
  readonly scanResultDlq: sqs.Queue;
  /** Every-minute job that marks the clean versions of completed uploads. */
  readonly job: ScheduledJobGrant;
};

/**
 * Queues the clean GuardDuty scan verdicts of the file bucket for the every-minute job that
 * rewrites the upload tag of a completed upload to `completed` (ADR 0163).
 *
 * Without this, the tag changes only when the API next reads the file, and the
 * `ExpireAbandonedUploads` lifecycle rule expires an attachment nobody opened in time.
 *
 * @param scope - Stack scope used to preserve stable construct identities.
 * @param input - File storage resources.
 * @returns The queues and the scheduled job.
 */
export function defineFileScanResults(scope: cdk.Stack, input: FileScanResultInput): FileScanResultResources {
  const { fileBucket, fileProofingTable } = input.fileStorage;

  const scanResultDlq = new sqs.Queue(scope, 'FileScanResultDlq', {
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    retentionPeriod: cdk.Duration.days(14),
  });
  const scanResultQueue = new sqs.Queue(scope, 'FileScanResultQueue', {
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    retentionPeriod: cdk.Duration.days(14),
    // Longer than one job run, so a message is never handled twice within a run.
    visibilityTimeout: cdk.Duration.minutes(5),
    deadLetterQueue: { queue: scanResultDlq, maxReceiveCount: 5 },
  });
  new events.Rule(scope, 'FileScanResultRule', {
    description: 'Queues clean malware scan verdicts of the file bucket for the upload tag job.',
    eventPattern: {
      source: ['aws.guardduty'],
      detailType: ['GuardDuty Malware Protection Object Scan Result'],
      detail: {
        s3ObjectDetails: { bucketName: [fileBucket.bucketName] },
        // Every other verdict keeps the pending tag, so the object expires.
        scanResultDetails: { scanResultStatus: ['NO_THREATS_FOUND'] },
      },
    },
    targets: [new eventsTargets.SqsQueue(scanResultQueue)],
  });
  new cloudwatch.Alarm(scope, 'FileScanResultDlqAlarm', {
    alarmDescription: 'A clean scan verdict could not be handled after five tries, so its attachment expires unless someone opens it; inspect the scan result dead-letter queue.',
    metric: scanResultDlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
    threshold: 1, evaluationPeriods: 1, datapointsToAlarm: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });

  return {
    scanResultQueue,
    scanResultDlq,
    job: {
      id: 'FileScanResult',
      runtimeScope: 'automation-schedule',
      // The role already holds ten managed policies with every optional module on, and its inline
      // policy is near its quota, so the statements join the small Triage schedule policy.
      policy: { sharedWith: 'TriageSchedule' },
      environment: {
        FILE_BUCKET_NAME: fileBucket.bucketName,
        FILE_PROOFING_TABLE_NAME: fileProofingTable.tableName,
        FILE_SCAN_RESULT_QUEUE_URL: scanResultQueue.queueUrl,
      },
      grant: (grantee) => {
        grantee.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'], resources: [scanResultQueue.queueArn],
        }));
        // Finds the File row by the File ID in the object key, then reads it strongly consistently.
        grantee.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['dynamodb:Query'], resources: [`${fileProofingTable.tableArn}/index/FileIdIndex`],
        }));
        grantee.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['dynamodb:GetItem'], resources: [fileProofingTable.tableArn],
        }));
        grantee.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['s3:GetObjectVersionTagging'], resources: [fileBucket.arnForObjects('workspaces/*')],
        }));
        // Rewrites only the upload tag; the bucket policy keeps the scan verdict tag unchanged.
        grantee.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['s3:PutObjectVersionTagging'],
          resources: [fileBucket.arnForObjects('workspaces/*')],
          conditions: {
            'ForAllValues:StringEquals': {
              's3:RequestObjectTagKeys': ['GuardDutyMalwareScanStatus', 'mukuroji-deleted', 'mukuroji-upload'],
            },
            StringEquals: { 's3:RequestObjectTag/mukuroji-upload': 'completed' },
          },
        }));
      },
    },
  };
}
