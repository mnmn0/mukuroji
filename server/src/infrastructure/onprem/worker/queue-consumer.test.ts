import { expect, test } from 'bun:test'
import { SQSClient } from '@aws-sdk/client-sqs'
import { pollQueue } from './queue-consumer'

for (const outcome of ['success', 'partial-failure', 'throw']) {
  test(`SQS ${outcome} acknowledges only successful processing`, async () => {
    const operations: string[] = []
    let handled = false
    const client = new SQSClient({
      region: 'us-east-1', endpoint: 'http://localhost:4566',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestHandler: {
        /** Returns a synthetic AWS JSON response without opening a socket. */
        async handle(request: { /** AWS JSON protocol headers. */ headers: Record<string, string> }) {
          const operation = request.headers['x-amz-target'] ?? ''
          operations.push(operation)
          return { response: {
            statusCode: 200, headers: { 'content-type': 'application/x-amz-json-1.0' },
            body: new TextEncoder().encode(JSON.stringify(operation.endsWith('ReceiveMessage')
              ? { Messages: [{ MessageId: 'message-1', ReceiptHandle: 'receipt-1', Body: '{}', MD5OfBody: '99914b932bd37a50b983c5e7c90ae93b', Attributes: { ApproximateReceiveCount: '2' } }] }
              : {})),
          } }
        },
      },
    })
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
