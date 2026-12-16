import { expect, test } from 'bun:test'
import { PostgresDynamoDbRequestHandler } from './request-handler'

test('stops waiting for the database when the caller aborts', async () => {
  const handler = new PostgresDynamoDbRequestHandler({
    query: () => new Promise(() => undefined),
    transaction: () => new Promise(() => undefined),
  })
  const controller = new AbortController()
  const pending = handler.handle(
    { headers: { 'x-amz-target': 'DynamoDB_20120810.DescribeTable' }, body: JSON.stringify({ TableName: 'items' }) },
    { abortSignal: controller.signal },
  )
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
})
