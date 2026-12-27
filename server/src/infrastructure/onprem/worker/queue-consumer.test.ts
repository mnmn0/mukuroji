import { expect, test } from 'bun:test'
import { SQSClient } from '@aws-sdk/client-sqs'
import { consumeQueue, pollQueue } from './queue-consumer'
import { WorkerTimeoutError } from './work-timeout'

/**
 * Creates an SQS client that answers from memory, with one message in the queue.
 *
 * @param operations - Receives the name of every operation sent.
 * @param neverAnswers - Suffix of the operation that gets no answer, if any.
 * @param unansweredRequests - How many requests of that operation get no answer; the later ones are answered.
 * @param bodies - Receives the JSON body of every operation sent.
 * @returns The client.
 */
function queueClient(
  operations: string[], neverAnswers?: string, unansweredRequests = Number.POSITIVE_INFINITY, bodies: string[] = [],
) {
  let unanswered = 0
  return new SQSClient({
    region: 'us-east-1', endpoint: 'http://localhost:4566',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestHandler: {
      /** Returns a synthetic AWS JSON response without opening a socket, or fails once the request is aborted. */
      async handle(
        request: {
          /** AWS JSON protocol headers. */ headers: Record<string, string>
          /** AWS JSON protocol body. */ body?: unknown
        },
        options?: { /** Signal the caller aborts the request with. */ abortSignal?: AbortSignal },
      ) {
        const operation = request.headers['x-amz-target'] ?? ''
        operations.push(operation)
        bodies.push(typeof request.body === 'string' ? request.body : '')
        if (neverAnswers && operation.endsWith(neverAnswers) && unanswered < unansweredRequests) {
          unanswered += 1
          // Like the SDK's HTTP handler, which rejects an aborted request with an AbortError.
          // A signal that aborted before the request got here raises no further event.
          await new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))
            if (options?.abortSignal?.aborted) abort()
            else options?.abortSignal?.addEventListener('abort', abort, { once: true })
          })
        }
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

test('hides a message for the time the queue asks for, from the receive on', async () => {
  const operations: string[] = []
  const bodies: string[] = []
  const client = queueClient(operations, undefined, undefined, bodies)
  await pollQueue(client, 'http://localhost:4566/000000000000/test', async () => {
    while (!operations.some((operation) => operation.endsWith('ChangeMessageVisibility'))) await Bun.sleep(1)
    return { batchItemFailures: [] }
  }, 0, 5, undefined, 1_500)
  const hidden = operations.flatMap((operation, index) =>
    operation.endsWith('ReceiveMessage') || operation.endsWith('ChangeMessageVisibility')
      ? [Number(/"VisibilityTimeout":(\d+)/.exec(bodies[index] ?? '')?.[1])]
      : [])
  expect(hidden.length).toBeGreaterThanOrEqual(2)
  expect(new Set(hidden)).toEqual(new Set([1_500]))
  client.destroy()
})

test('asks for the whole hidden time at the receive, so failed extensions do not shorten it', async () => {
  const operations: string[] = []
  const bodies: string[] = []
  const client = queueClient(operations, 'ChangeMessageVisibility', undefined, bodies)
  const pending = pollQueue(client, 'http://localhost:4566/000000000000/test', async () => {
    while (!operations.some((operation) => operation.endsWith('ChangeMessageVisibility'))) await Bun.sleep(1)
    return { batchItemFailures: [] }
  }, 0, 5, 20, 2_400)
  await expect(pending).rejects.toThrow('SQS visibility renewal failed; message retained.')
  expect(bodies[operations.findIndex((operation) => operation.endsWith('ReceiveMessage'))]).toContain('"VisibilityTimeout":2400')
  expect(operations.some((operation) => operation.endsWith('DeleteMessage'))).toBe(false)
  client.destroy()
})

for (const operation of ['ReceiveMessage', 'DeleteMessage']) {
  test(`gives up a ${operation} that SQS does not answer in time`, async () => {
    const operations: string[] = []
    const client = queueClient(operations, operation)
    const startedAt = performance.now()
    const pending = pollQueue(client, 'http://localhost:4566/000000000000/test', async () => ({ batchItemFailures: [] }), 0, 60_000, 20)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(performance.now() - startedAt).toBeLessThan(1_000)
    expect(operations.at(-1)?.endsWith(operation)).toBe(true)
    client.destroy()
  })
}

test('polls again after a receive that SQS did not answer in time', async () => {
  const operations: string[] = []
  const client = queueClient(operations, 'ReceiveMessage', 1)
  const stopping = new AbortController()
  const events: string[] = []
  let handled = 0
  await consumeQueue({
    client, name: 'webhook-delivery', queueUrl: 'http://localhost:4566/000000000000/test', timeoutMilliseconds: 1_000,
    handle: async () => {
      handled += 1
      stopping.abort()
      return { batchItemFailures: [] }
    },
    isAllowed: async () => true,
    log: (_level, event) => events.push(event),
    signal: stopping.signal, onTimeout: () => events.push('timeout'),
    waitTimeSeconds: 0, retryMilliseconds: 1, requestTimeoutMilliseconds: 20,
  })
  expect(handled).toBe(1)
  expect(events).toEqual(['worker.queue.failed'])
  expect(operations.map((operation) => operation.split('.').at(-1))).toEqual(['ReceiveMessage', 'ReceiveMessage', 'DeleteMessage'])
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
