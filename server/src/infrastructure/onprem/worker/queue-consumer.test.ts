import { expect, test } from 'bun:test'
import { SQSClient } from '@aws-sdk/client-sqs'
import { consumeQueue, pollQueue } from './queue-consumer'
import { WorkerTimeoutError } from './work-timeout'

/**
 * Creates an SQS client that answers from memory, with one message in the queue.
 *
 * @param operations - Receives the name of every operation sent.
 * @param neverAnswers - Suffix of the operation that gets no answer, if any.
 * @returns The client.
 */
function queueClient(operations: string[], neverAnswers?: string) {
  return new SQSClient({
    region: 'us-east-1', endpoint: 'http://localhost:4566',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestHandler: {
      /** Returns a synthetic AWS JSON response without opening a socket. */
      async handle(request: { /** AWS JSON protocol headers. */ headers: Record<string, string> }) {
        const operation = request.headers['x-amz-target'] ?? ''
        operations.push(operation)
        if (neverAnswers && operation.endsWith(neverAnswers)) await new Promise(() => undefined)
        return { response: {
          statusCode: 200, headers: { 'content-type': 'application/x-amz-json-1.0' },
          body: new TextEncoder().encode(JSON.stringify(operation.endsWith('ReceiveMessage')
            ? { Messages: [{ MessageId: 'message-1', ReceiptHandle: 'receipt-1', Body: '{}', MD5OfBody: '99914b932bd37a50b983c5e7c90ae93b', Attributes: { ApproximateReceiveCount: '2' } }] }
            : {})),
        } }
      },
    },
  })
}

for (const outcome of ['success', 'partial-failure', 'throw']) {
  test(`SQS ${outcome} acknowledges only successful processing`, async () => {
    const operations: string[] = []
    let handled = false
    const client = queueClient(operations)
    const pending = pollQueue(client, 'http://localhost:4566/000000000000/test', async (event) => {
      handled = true
      expect(event.Records?.[0]?.attributes?.ApproximateReceiveCount).toBe('2')
      if (outcome === 'throw') throw new Error('simulated failure')
      return { batchItemFailures: outcome === 'partial-failure' ? [{ itemIdentifier: 'message-1' }] : [] }
    })
    if (outcome === 'success') expect(await pending).toBe(1)
    else await expect(pending).rejects.toThrow()
    expect(handled).toBe(true)
    expect(operations.some((operation) => operation.endsWith('DeleteMessage'))).toBe(outcome === 'success')
    client.destroy()
  })
}

test('a handler that ran too long is reported at once while a visibility renewal gets no answer', async () => {
  const operations: string[] = []
  const client = queueClient(operations, 'ChangeMessageVisibility')
  const startedAt = performance.now()
  const pending = pollQueue(client, 'http://localhost:4566/000000000000/test', async () => {
    while (!operations.some((operation) => operation.endsWith('ChangeMessageVisibility'))) await Bun.sleep(1)
    throw new WorkerTimeoutError(1)
  }, 1, 5)
  await expect(pending).rejects.toBeInstanceOf(WorkerTimeoutError)
  expect(performance.now() - startedAt).toBeLessThan(1_000)
  expect(operations.some((operation) => operation.endsWith('DeleteMessage'))).toBe(false)
  client.destroy()
})

test('receives nothing while runtime control blocks workers, and consumes again once they are allowed', async () => {
  const operations: string[] = []
  const client = queueClient(operations)
  const stopping = new AbortController()
  let allowed = false
  let checks = 0
  let handled = 0
  const consuming = consumeQueue({
    client, name: 'webhook-delivery', queueUrl: 'http://localhost:4566/000000000000/test', timeoutMilliseconds: 1_000,
    handle: async () => {
      handled += 1
      stopping.abort()
      return { batchItemFailures: [] }
    },
    isAllowed: async () => {
      checks += 1
      return allowed
    },
    log: () => undefined, signal: stopping.signal, onTimeout: () => undefined, waitTimeSeconds: 0, retryMilliseconds: 1,
  })
  while (checks < 5) await Bun.sleep(1)
  expect(operations).toEqual([])
  allowed = true
  await consuming
  expect(handled).toBe(1)
  expect(operations.map((operation) => operation.split('.').at(-1))).toEqual(['ReceiveMessage', 'DeleteMessage'])
  client.destroy()
})

test('stops the process after a message ran too long', async () => {
  const client = queueClient([])
  const stopping = new AbortController()
  const timeouts: string[] = []
  await consumeQueue({
    client, name: 'connector-sync', queueUrl: 'http://localhost:4566/000000000000/test', timeoutMilliseconds: 5,
    handle: () => new Promise(() => undefined),
    isAllowed: async () => true,
    log: () => undefined, signal: stopping.signal, waitTimeSeconds: 0, retryMilliseconds: 1,
    onTimeout: (name) => {
      timeouts.push(name)
      stopping.abort()
    },
  })
  expect(timeouts).toEqual(['connector-sync'])
  client.destroy()
})
