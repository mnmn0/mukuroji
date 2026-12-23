import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs'
import type { BatchResponse } from '../../aws/dynamodb-stream'

/** One SQS message in the shape Lambda handlers receive. */
export interface QueueRecord {
  /** SQS message ID. */
  messageId?: string
  /** Message body. */
  body?: string
  /** SQS system attributes such as `ApproximateReceiveCount`. */
  attributes?: Record<string, string>
}

/** SQS batch in the shape Lambda handlers receive. */
export interface QueueEvent {
  /** Messages of the batch. */
  Records?: QueueRecord[]
}

/**
 * Delivers one message to a Lambda batch handler, retaining a failed message for SQS redrive.
 *
 * Several processes may poll the same queue: SQS hides a received message from the others, and the
 * visibility timeout is extended while the handler runs.
 *
 * @param client - SQS client.
 * @param queueUrl - Queue URL.
 * @param handle - Existing application batch handler.
 * @param waitTimeSeconds - How long one receive waits for a message.
 * @returns Number of messages received.
 */
export async function pollQueue(
  client: SQSClient,
  queueUrl: string,
  handle: (event: QueueEvent) => Promise<BatchResponse>,
  waitTimeSeconds = 1,
): Promise<number> {
  const batch = await client.send(new ReceiveMessageCommand({
    QueueUrl: queueUrl,
    MaxNumberOfMessages: 1,
    WaitTimeSeconds: waitTimeSeconds,
    MessageSystemAttributeNames: ['ApproximateReceiveCount'],
  }))
  for (const message of batch.Messages ?? []) {
    if (!message.MessageId || !message.ReceiptHandle) throw new Error('Invalid SQS envelope.')
    let renewal = Promise.resolve()
    let renewalFailed = false
    const timer = setInterval(() => {
      renewal = renewal.then(async () => {
        try {
          await client.send(new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: 900,
          }))
        } catch {
          renewalFailed = true
        }
      })
    }, 60_000)
    let result: BatchResponse
    try {
      result = await handle({ Records: [{
        messageId: message.MessageId,
        body: message.Body,
        attributes: message.Attributes,
      }] })
    } finally {
      clearInterval(timer)
      await renewal
    }
    if (renewalFailed) throw new Error('SQS visibility renewal failed; message retained.')
    if (result.batchItemFailures.length === 0) {
      await client.send(new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }))
    } else {
      throw new Error('SQS handler reported a failed message; retained for retry.')
    }
  }
  return batch.Messages?.length ?? 0
}
