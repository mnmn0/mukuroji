import { expect, test } from 'bun:test'
import { SQSClient } from '@aws-sdk/client-sqs'
import { pollQueue } from '../../infrastructure/onprem/worker/queue-consumer'
import { WORK_ITEM_IMPORT_LEASE_SECONDS } from '../../modules/work-items/work-item-import'
import { WORK_ITEM_IMPORT_TIMEOUT_SECONDS, WORK_ITEM_IMPORT_VISIBILITY_SECONDS } from './onprem-worker'

/** Clock that the queue and the import lease of one test share. */
interface TestClock {
  /** Seconds since the test began. */
  seconds: number
}

/**
 * Creates an SQS client that holds one message and hides it by the test's clock, as SQS does by its own.
 * It never answers an extension of the visibility timeout.
 *
 * @param clock - Clock of the test.
 * @param operations - Receives the name of every operation sent.
 * @returns The client.
 */
function queueWithOneMessage(clock: TestClock, operations: string[]) {
  let visibleAtSeconds = 0
  let deleted = false
  return new SQSClient({
    region: 'us-east-1', endpoint: 'http://localhost:4566',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestHandler: {
      /** Answers from memory without opening a socket, or fails once an unanswered request is aborted. */
      async handle(
        request: {
          /** AWS JSON protocol headers. */ headers: Record<string, string>
          /** AWS JSON protocol body. */ body?: unknown
        },
        options?: { /** Signal the caller aborts the request with. */ abortSignal?: AbortSignal },
      ) {
        const operation = (request.headers['x-amz-target'] ?? '').split('.').at(-1) ?? ''
        operations.push(operation)
        let answer = {}
        if (operation === 'ChangeMessageVisibility') {
          await new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))
            if (options?.abortSignal?.aborted) abort()
            else options?.abortSignal?.addEventListener('abort', abort, { once: true })
          })
        }
        if (operation === 'DeleteMessage') deleted = true
        if (operation === 'ReceiveMessage' && !deleted && clock.seconds >= visibleAtSeconds) {
          const body = typeof request.body === 'string' ? request.body : ''
          visibleAtSeconds = clock.seconds + Number(/"VisibilityTimeout":(\d+)/.exec(body)?.[1])
          answer = { Messages: [{ MessageId: 'message-1', ReceiptHandle: 'receipt-1', Body: '{}', MD5OfBody: '99914b932bd37a50b983c5e7c90ae93b' }] }
        }
        return { response: {
          statusCode: 200, headers: { 'content-type': 'application/x-amz-json-1.0' },
          body: new TextEncoder().encode(JSON.stringify(answer)),
        } }
      },
    },
  })
}

test('the message of a dead worker comes back only after its import lease has run out, even when no extension succeeded', () => {
  // The handler may renew the lease until its time limit, which starts after the receive. With every
  // extension failed, the message comes back this long after the receive.
  const latestLeaseEndSeconds = WORK_ITEM_IMPORT_TIMEOUT_SECONDS + WORK_ITEM_IMPORT_LEASE_SECONDS
  // Room for the answer of the receive, the last step in flight when the limit passes, and clocks that differ.
  const marginSeconds = 60
  expect(WORK_ITEM_IMPORT_VISIBILITY_SECONDS).toBeGreaterThan(latestLeaseEndSeconds + marginSeconds)
})

test('an import resumes after its worker died with every visibility extension failed', async () => {
  const clock: TestClock = { seconds: 0 }
  const operations: string[] = []
  const client = queueWithOneMessage(clock, operations)
  const queueUrl = 'http://localhost:4566/000000000000/work-item-import'
  let leaseEndsAtSeconds = -1
  /**
   * Claims the import as the import module does: only once the lease of the previous worker has run out.
   *
   * @returns Whether this worker now holds the import.
   */
  const claim = () => {
    if (leaseEndsAtSeconds >= clock.seconds) return false
    leaseEndsAtSeconds = clock.seconds + WORK_ITEM_IMPORT_LEASE_SECONDS
    return true
  }
  /**
   * Polls once as the worker does for the import queue.
   *
   * @param handle - Handler of the worker that polls.
   * @returns Number of messages received.
   */
  const poll = (handle: Parameters<typeof pollQueue>[2]) =>
    pollQueue(client, queueUrl, handle, 0, 5, 20, WORK_ITEM_IMPORT_VISIBILITY_SECONDS)

  const died = poll(async () => {
    expect(claim()).toBe(true)
    // The import records steps, and renews its lease with each, until the handler's time limit.
    clock.seconds += WORK_ITEM_IMPORT_TIMEOUT_SECONDS
    leaseEndsAtSeconds = clock.seconds + WORK_ITEM_IMPORT_LEASE_SECONDS
    while (!operations.includes('ChangeMessageVisibility')) await Bun.sleep(1)
    // The process dies here: it neither releases the lease nor deletes the message.
    throw new Error('process died')
  })
  await expect(died).rejects.toThrow('process died')

  // A worker that received the message while the lease is held would delete it and end the import for good.
  clock.seconds = leaseEndsAtSeconds
  expect(await poll(async () => {
    throw new Error('received while the lease is held')
  })).toBe(0)

  clock.seconds = WORK_ITEM_IMPORT_VISIBILITY_SECONDS
  let resumed = false
  expect(await poll(async () => {
    resumed = claim()
    return { batchItemFailures: [] }
  })).toBe(1)
  expect(resumed).toBe(true)
  expect(operations.at(-1)).toBe('DeleteMessage')
  client.destroy()
})
