import { DeleteMessageBatchCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs'
import type { FileScanResultQueue } from '../../application/file-scan-results'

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
