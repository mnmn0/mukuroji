import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs'
import type { BatchResponse } from '../../aws/dynamodb-stream'
import { pause } from './stream-consumer'
import { describeWorkerError, type WorkerLog } from './worker-log'
import { WorkerTimeoutError, withWorkTimeout } from './work-timeout'

/** Longest wait for a visibility renewal that is still in flight after the handler returned. */
const RENEWAL_WAIT_MILLISECONDS = 5_000

/** Longest wait for an answer from SQS, on top of the long poll of a receive. */
const REQUEST_TIMEOUT_MILLISECONDS = 10_000

/** How long a received message stays hidden from other consumers unless the queue needs longer. */
const VISIBILITY_SECONDS = 900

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
 * Several processes may poll the same queue. SQS hides a received message from the others while its
 * visibility timeout runs, which is extended while the handler runs, but a standard queue may still
 * deliver a message more than once, so the handler has to give the same result when it does.
 * The visibility timeout is set when the message is received and not left to the queue's own
 * setting, so a process that dies before the first extension leaves the message hidden just as long.
 *
 * Every request to SQS is aborted when no answer arrives in time: the SDK's HTTP handler has no
 * response deadline of its own, and an endpoint that keeps the connection open without answering
 * would otherwise stop the caller's loop for good.
 *
 * @param client - SQS client.
 * @param queueUrl - Queue URL.
 * @param handle - Existing application batch handler.
 * @param waitTimeSeconds - How long one receive waits for a message.
 * @param renewalMilliseconds - Pause between two extensions of the visibility timeout.
 * @param requestTimeoutMilliseconds - Longest wait for an answer from SQS, on top of the long poll of a receive.
 * @param visibilitySeconds - How long the message stays hidden after it is received and after every extension.
 * @returns Number of messages received.
 * @throws Error when SQS does not answer in time, the handler fails or reports a failed message, or
 *   the visibility timeout could not be extended.
 */
export async function pollQueue(
  client: SQSClient,
  queueUrl: string,
  handle: (event: QueueEvent) => Promise<BatchResponse>,
  waitTimeSeconds = 1,
  renewalMilliseconds = 60_000,
  requestTimeoutMilliseconds = REQUEST_TIMEOUT_MILLISECONDS,
  visibilitySeconds = VISIBILITY_SECONDS,
): Promise<number> {
  const batch = await client.send(new ReceiveMessageCommand({
    QueueUrl: queueUrl,
    MaxNumberOfMessages: 1,
    WaitTimeSeconds: waitTimeSeconds,
    VisibilityTimeout: visibilitySeconds,
    MessageSystemAttributeNames: ['ApproximateReceiveCount'],
  }), { abortSignal: AbortSignal.timeout(waitTimeSeconds * 1_000 + requestTimeoutMilliseconds) })
  for (const message of batch.Messages ?? []) {
    if (!message.MessageId || !message.ReceiptHandle) throw new Error('Invalid SQS envelope.')
    let renewal = Promise.resolve()
    let renewalFailed = false
    const timer = setInterval(() => {
      renewal = renewal.then(async () => {
        try {
          await client.send(new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: visibilitySeconds,
          }), { abortSignal: AbortSignal.timeout(requestTimeoutMilliseconds) })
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
      }), { abortSignal: AbortSignal.timeout(requestTimeoutMilliseconds) })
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
  /** Longest wait for an answer from SQS, on top of the long poll of a receive. */
  readonly requestTimeoutMilliseconds?: number
  /** How long a message stays hidden after it is received and after every extension. */
  readonly visibilitySeconds?: number
}

/**
 * Consumes one queue until the signal aborts.
 *
 * Nothing is received while runtime control blocks workers: the handler would refuse the message,
 * and every receive counts toward the limit after which SQS moves a message to the dead letter
 * queue. The messages wait in the queue and are processed once workers are allowed again.
 * A receive or a delete that SQS does not answer in time is logged and retried like any failed poll.
 *
 * @param options - Queue, handler, and collaborators.
 * @returns Resolves after the current message once the signal aborts.
 */
export async function consumeQueue(options: QueueConsumerOptions): Promise<void> {
  const {
    client, name, queueUrl, timeoutMilliseconds, handle, isAllowed, log, signal, onTimeout,
    waitTimeSeconds = 10, retryMilliseconds = 5_000, requestTimeoutMilliseconds, visibilitySeconds,
  } = options
  while (!signal.aborted) {
    try {
      if (await isAllowed()) {
        await pollQueue(
          client, queueUrl, (event) => withWorkTimeout(timeoutMilliseconds, () => handle(event)),
          waitTimeSeconds, undefined, requestTimeoutMilliseconds, visibilitySeconds,
        )
        continue
      }
    } catch (error) {
      log('error', 'worker.queue.failed', { queue: name, error: describeWorkerError(error) })
      if (error instanceof WorkerTimeoutError) onTimeout(name)
    }
    await pause(retryMilliseconds, signal)
  }
}
