import { expect, test } from 'bun:test'
import { DynamoDBStreamsClient } from '@aws-sdk/client-dynamodb-streams'
import { DynamoDbStreamSource, StreamRemovedError } from './dynamodb-stream-source'

/** Reply of one fake DynamoDB Streams call: a JSON body, or an error name. */
type Reply = Record<string, unknown> | string

/** Creates a source whose requests are answered in order, and the requests it sent. */
function sourceAnswering(replies: Reply[]) {
  const requests: { operation: string, body: Record<string, unknown> }[] = []
  const client = new DynamoDBStreamsClient({
    region: 'us-east-1', endpoint: 'http://localhost:4566', maxAttempts: 1,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestHandler: {
      /** Answers with the next reply without opening a socket. */
      async handle(request: {
        /** AWS JSON protocol headers. */
        headers: Record<string, string>
        /** JSON request body. */
        body: string
      }) {
        requests.push({ operation: request.headers['x-amz-target']?.split('.').at(-1) ?? '', body: JSON.parse(request.body) })
        const reply = replies.shift()
        if (reply === undefined) throw new Error('unexpected request')
        return { response: {
          statusCode: typeof reply === 'string' ? 400 : 200,
          headers: { 'content-type': 'application/x-amz-json-1.0' },
          body: new TextEncoder().encode(JSON.stringify(typeof reply === 'string' ? { __type: reply, message: reply } : reply)),
        } }
      },
    },
  })
  return { requests, source: new DynamoDbStreamSource(client, 'arn:stream') }
}

test('lists every page of shards, parents first, and drops parents the stream no longer lists', async () => {
  const { source } = sourceAnswering([
    { StreamDescription: { Shards: [{ ShardId: 'child', ParentShardId: 'parent' }], LastEvaluatedShardId: 'child' } },
    { StreamDescription: { Shards: [{ ShardId: 'parent', ParentShardId: 'trimmed' }] } },
  ])
  expect(await source.listShards()).toEqual([{ id: 'parent' }, { id: 'child', parentId: 'parent' }])
})

test('continues an iterator only from the position it stands at', async () => {
  const { requests, source } = sourceAnswering([
    { ShardIterator: 'i1' },
    { Records: [{ dynamodb: { SequenceNumber: '11' } }, { dynamodb: { SequenceNumber: '12' } }], NextShardIterator: 'i2' },
    { Records: [], NextShardIterator: 'i3' },
    { ShardIterator: 'i4' },
    { Records: [{ dynamodb: { SequenceNumber: '12' } }] },
  ])
  expect((await source.read('shard', undefined, 10)).records).toHaveLength(2)
  expect(await source.read('shard', '12', 10)).toEqual({ records: [], end: false, gap: false })
  // After a failure the consumer goes back to 11, which the cached iterator has passed.
  expect((await source.read('shard', '11', 1)).end).toBe(true)
  expect(requests.map((request) => request.operation)).toEqual([
    'GetShardIterator', 'GetRecords', 'GetRecords', 'GetShardIterator', 'GetRecords',
  ])
  expect(requests[0]?.body).toMatchObject({ ShardIteratorType: 'TRIM_HORIZON' })
  expect(requests[3]?.body).toMatchObject({ ShardIteratorType: 'AFTER_SEQUENCE_NUMBER', SequenceNumber: '11' })
})

test('starts at the oldest record and reports a gap when the position was trimmed', async () => {
  const { source } = sourceAnswering([
    'TrimmedDataAccessException',
    { ShardIterator: 'i1' },
    { Records: [{ dynamodb: { SequenceNumber: '90' } }], NextShardIterator: 'i2' },
  ])
  const page = await source.read('shard', '11', 10)
  expect(page.gap).toBe(true)
  expect(page.records).toHaveLength(1)
})

test('opens a new iterator after a failed read', async () => {
  const { requests, source } = sourceAnswering([
    { ShardIterator: 'i1' }, { Records: [], NextShardIterator: 'i2' },
    'ExpiredIteratorException',
    { ShardIterator: 'i3' }, { Records: [], NextShardIterator: 'i4' },
  ])
  await source.read('shard', '11', 10)
  await expect(source.read('shard', '11', 10)).rejects.toThrow('ExpiredIteratorException')
  await source.read('shard', '11', 10)
  expect(requests.at(-1)?.body).toMatchObject({ ShardIterator: 'i3' })
})

test('tells a removed stream apart from other failures', async () => {
  const { source } = sourceAnswering(['ResourceNotFoundException', 'InternalServerError'])
  await expect(source.listShards()).rejects.toThrow(StreamRemovedError)
  await expect(source.listShards()).rejects.not.toBeInstanceOf(StreamRemovedError)
})

test('gives up on a service that keeps the connection open without answering', async () => {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  try {
    const client = new DynamoDBStreamsClient({
      region: 'us-east-1', endpoint: `http://127.0.0.1:${server.port}`,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    })
    const source = new DynamoDbStreamSource(client, 'arn:stream', 50)
    await expect(source.listShards()).rejects.toThrow()
    await expect(source.read('shard', undefined, 10)).rejects.toThrow()
  } finally {
    server.stop(true)
  }
}, 2_000)
