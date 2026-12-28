import { DeleteMessageBatchCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { createAwsSdkClient } from '../../infrastructure/aws/aws-sdk-client'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { createFileScanResultTelemetry, drainFileScanResults, type FileScanResultQueue } from '../../modules/files'
import { createDefaultFileProofingClient } from '../../modules/files/file-proofing'

/**
 * Wraps the SQS queue that EventBridge fills with malware scan verdicts of the file bucket.
 *
 * @param sqs - SQS client.
 * @param queueUrl - Scan verdict queue URL.
 * @returns Scan verdict queue port.
 */
export function createSqsFileScanResultQueue(sqs: Pick<SQSClient, 'send'>, queueUrl: string): FileScanResultQueue {
  return {
    /**
     * Receives verdict messages without waiting for new ones.
     *
     * @param limit - Most messages to receive, at most ten.
     * @returns Messages that carry both a receipt handle and a body.
     */
    async receive(limit) {
      const result = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: limit, WaitTimeSeconds: 0 }))
      return (result.Messages ?? []).flatMap((message) =>
        message.ReceiptHandle && typeof message.Body === 'string' ? [{ handle: message.ReceiptHandle, body: message.Body }] : [])
    },
    /**
     * Deletes handled messages in one batch.
     *
     * @param messages - Messages to delete.
     * @throws When SQS reports a message it did not delete.
     */
    async acknowledge(messages) {
      const result = await sqs.send(new DeleteMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: messages.map((message, index) => ({ Id: String(index), ReceiptHandle: message.handle })),
      }))
      // An undeleted message is received again; marking a version twice is harmless.
      if ((result.Failed ?? []).length > 0) throw new Error('File scan result acknowledgement failed.')
    },
  }
}

/**
 * Creates the scheduled job that marks clean versions of completed uploads, so the abandoned-upload
 * lifecycle rule leaves them alone. Without a configured queue the job does nothing.
 *
 * @returns A handler that returns the number of versions marked.
 */
export function createProductionFileScanResultHandler(): () => Promise<number> {
  const environment = loadServerConfig().environment
  const queueUrl = environment.FILE_SCAN_RESULT_QUEUE_URL?.trim()
  if (!queueUrl) return async () => 0
  const bucketName = environment.FILE_BUCKET_NAME?.trim()
  if (!bucketName || !environment.FILE_PROOFING_TABLE_NAME?.trim()) {
    throw new Error('File scan result runtime is not configured.')
  }
  const queue = createSqsFileScanResultQueue(createAwsSdkClient(SQSClient, { region: loadServerConfig().awsRegion }), queueUrl)
  const files = createDefaultFileProofingClient()
  return () => drainFileScanResults({ queue, bucketName, files, telemetry: createFileScanResultTelemetry(), now: () => new Date() })
}
