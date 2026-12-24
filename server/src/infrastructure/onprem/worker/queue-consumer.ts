import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs'
import type { BatchResponse } from '../../aws/dynamodb-stream'
import { pause } from './stream-consumer'
import { describeWorkerError, type WorkerLog } from './worker-log'
import { WorkerTimeoutError, withWorkTimeout } from './work-timeout'

/** Longest wait for a visibility renewal that is still in flight after the handler returned. */
const RENEWAL_WAIT_MILLISECONDS = 5_000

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
 * @param renewalMilliseconds - Pause between two extensions of the visibility timeout.
 * @returns Number of messages received.
 */
export async function pollQueue(
  client: SQSClient,
  queueUrl: string,
  handle: (event: QueueEvent) => Promise<BatchResponse>,
  waitTimeSeconds = 1,
  renewalMilliseconds = 60_000,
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
    }, renewalMilliseconds)
    let result: BatchResponse
    try {
      result = await handle({ Records: [{
        messageId: message.MessageId,
        body: message.Body,
        attributes: message.Attributes,
      }] })
    } finally {
      // A failed handler reaches the caller without waiting for SQS: after a handler that ran too
      // long the caller stops the process, and a renewal that never answers must not delay that.
      clearInterval(timer)
    }
    // The renewal never rejects, so only the limit can.
    const renewed = await withWorkTimeout(RENEWAL_WAIT_MILLISECONDS, () => renewal).then(() => true, () => false)
    if (!renewed || renewalFailed) throw new Error('SQS visibility renewal failed; message retained.')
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

/** One queue to consume and what the consumer needs around it. */
export interface QueueConsumerOptions {
  /** SQS client. */
  readonly client: SQSClient
  /** Name used in logs and given to `onTimeout`. */
  readonly name: string
  /** Queue URL. */
  readonly queueUrl: string
  /** Longest time one message may take. */
  readonly timeoutMilliseconds: number
  /** Existing application batch handler. */
  readonly handle: (event: QueueEvent) => Promise<BatchResponse>
  /** Returns whether runtime control lets the handler run now. */
  readonly isAllowed: () => Promise<boolean>
  /** Worker logger. */
  readonly log: WorkerLog
  /** Aborted when the process should stop after the current message. */
  readonly signal: AbortSignal
  /** Stops the process after a message that cannot be cancelled ran too long. */
  readonly onTimeout: (name: string) => void
  /** How long one receive waits for a message. */
  readonly waitTimeSeconds?: number
  /** Pause after a failed message or poll, and between two checks while runtime control blocks workers. */
  readonly retryMilliseconds?: number
}

/**
 * Consumes one queue until the signal aborts.
 *
 * Nothing is received while runtime control blocks workers: the handler would refuse the message,
 * and every receive counts toward the limit after which SQS moves a message to the dead letter
 * queue. The messages wait in the queue and are processed once workers are allowed again.
 *
 * @param options - Queue, handler, and collaborators.
 * @returns Resolves after the current message once the signal aborts.
 */
export async function consumeQueue(options: QueueConsumerOptions): Promise<void> {
  const {
    client, name, queueUrl, timeoutMilliseconds, handle, isAllowed, log, signal, onTimeout,
    waitTimeSeconds = 10, retryMilliseconds = 5_000,
  } = options
  while (!signal.aborted) {
    try {
      if (await isAllowed()) {
        await pollQueue(client, queueUrl, (event) => withWorkTimeout(timeoutMilliseconds, () => handle(event)), waitTimeSeconds)
        continue
      }
    } catch (error) {
      log('error', 'worker.queue.failed', { queue: name, error: describeWorkerError(error) })
      if (error instanceof WorkerTimeoutError) onTimeout(name)
    }
    await pause(retryMilliseconds, signal)
  }
}
