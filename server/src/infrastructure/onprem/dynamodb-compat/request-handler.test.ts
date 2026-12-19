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

test('does not start the work when the signal is already aborted', async () => {
  let queries = 0
  const handler = new PostgresDynamoDbRequestHandler({
    query: async () => {
      queries += 1
      return []
    },
    transaction: async (work) => {
      queries += 1
      return await work({ query: async () => [] })
    },
  })
  const controller = new AbortController()
  controller.abort()
  const pending = handler.handle(
    { headers: { 'x-amz-target': 'DynamoDB_20120810.DescribeTable' }, body: JSON.stringify({ TableName: 'items' }) },
    { abortSignal: controller.signal },
  )
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(queries).toBe(0)
})
