import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { DynamoDbCompatEngine } from './operations'
import { PostgresItemStore } from './postgres-store'
import { parseTableSchema } from './table-schema'

/**
 * Opens an engine on an in-process database.
 *
 * @param pglite - Database shared by the engines of one test.
 * @returns A compat engine.
 */
function openEngine(pglite: PGlite): DynamoDbCompatEngine {
  return new DynamoDbCompatEngine({
    query: async (text, params) => (await pglite.query<Record<string, unknown>>(text, [...params])).rows,
    transaction: (work) => pglite.transaction((transaction) => work({
      query: async (text, params) => (await transaction.query<Record<string, unknown>>(text, [...params])).rows,
    })),
  })
}

// The AWS SDK drops a `__proto__` attribute while it parses a response, so this checks the
// engine's own output instead of a round trip through a client.
test('stores and returns an attribute named __proto__ as data', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('PutItem', JSON.parse('{"TableName":"items","Item":{"id":{"S":"a"},"__proto__":{"S":"kept"},"nested":{"M":{"__proto__":{"N":"1"}}}}}'))

    const output = await engine.execute('GetItem', { TableName: 'items', Key: { id: { S: 'a' } } })
    const item: unknown = output.Item
    expect(typeof item === 'object' && item !== null && Object.hasOwn(item, '__proto__')).toBe(true)
    expect(JSON.parse(JSON.stringify(item))).toEqual(JSON.parse('{"id":{"S":"a"},"__proto__":{"S":"kept"},"nested":{"M":{"__proto__":{"N":"1"}}}}'))
  } finally {
    await pglite.close()
  }
})

test('rejects a write to a table that another process deleted after this one cached it', async () => {
  const pglite = new PGlite()
  const writer = openEngine(pglite)
  const other = openEngine(pglite)
  try {
    await writer.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await writer.execute('PutItem', { TableName: 'items', Item: { id: { S: 'a' } } })
    await other.execute('DeleteTable', { TableName: 'items' })

    const write = writer.execute('PutItem', { TableName: 'items', Item: { id: { S: 'b' } } })
    await expect(write).rejects.toMatchObject({ errorName: 'ResourceNotFoundException' })
    const rows = await pglite.query('select count(*)::int as count from mukuroji_ddb_items')
    expect(rows.rows).toEqual([{ count: 0 }])
  } finally {
    await pglite.close()
  }
})

test('answers DescribeTable from the database, not from the schema cache', async () => {
  const pglite = new PGlite()
  const reader = openEngine(pglite)
  const other = openEngine(pglite)
  try {
    await reader.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await reader.execute('DescribeTable', { TableName: 'items' })
    await other.execute('DeleteTable', { TableName: 'items' })

    await expect(reader.execute('DescribeTable', { TableName: 'items' })).rejects.toMatchObject({ errorName: 'ResourceNotFoundException' })
  } finally {
    await pglite.close()
  }
})

test('reads a table that another process recreated with a different key', async () => {
  const pglite = new PGlite()
  const reader = openEngine(pglite)
  const other = openEngine(pglite)
  try {
    await reader.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await reader.execute('GetItem', { TableName: 'items', Key: { id: { S: 'a' } } })
    await other.execute('DeleteTable', { TableName: 'items' })
    await other.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'code', AttributeType: 'N' }],
      KeySchema: [{ AttributeName: 'code', KeyType: 'HASH' }],
    })
    await other.execute('PutItem', { TableName: 'items', Item: { code: { N: '1' } } })

    const output = await reader.execute('GetItem', { TableName: 'items', Key: { code: { N: '1' } } })
    expect(output.Item).toEqual({ code: { N: '1' } })
  } finally {
    await pglite.close()
  }
})

test('counts significant digits, not padding zeros, in item sizes', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const tiny = Array.from({ length: 7000 }, () => ({ N: '1E-130' }))
    await engine.execute('PutItem', { TableName: 'items', Item: { id: { S: 'numbers' }, values: { L: tiny } } })
    const output = await engine.execute('GetItem', { TableName: 'items', Key: { id: { S: 'numbers' } } })
    expect(output.Item).toBeDefined()
  } finally {
    await pglite.close()
  }
})

test('rejects an empty binary key value', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'blobs',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'B' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await expect(engine.execute('PutItem', { TableName: 'blobs', Item: { id: { B: '' } } }))
      .rejects.toMatchObject({ errorName: 'ValidationException' })
    await engine.execute('PutItem', { TableName: 'blobs', Item: { id: { B: 'AQ==' }, empty: { B: '' } } })
  } finally {
    await pglite.close()
  }
})

test('keeps a table created with deletion protection', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'protected',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      DeletionProtectionEnabled: true,
    })
    await expect(engine.execute('DeleteTable', { TableName: 'protected' })).rejects.toMatchObject({ errorName: 'ValidationException' })
    const described = await engine.execute('DescribeTable', { TableName: 'protected' })
    expect(described.Table).toBeDefined()
  } finally {
    await pglite.close()
  }
})

test('changes only the TTL of a table, and fails for a missing table', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'expiring',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('UpdateTimeToLive', { TableName: 'expiring', TimeToLiveSpecification: { Enabled: true, AttributeName: 'expiresAt' } })
    expect(await engine.execute('DescribeTimeToLive', { TableName: 'expiring' }))
      .toEqual({ TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED', AttributeName: 'expiresAt' } })
    await expect(engine.execute('UpdateTimeToLive', { TableName: 'missing', TimeToLiveSpecification: { Enabled: true, AttributeName: 'expiresAt' } }))
      .rejects.toMatchObject({ errorName: 'ResourceNotFoundException' })
  } finally {
    await pglite.close()
  }
})

test('counts the ClientRequestToken window from the commit, not from the write', async () => {
  const pglite = new PGlite()
  let committedAt = 0
  const engine = new DynamoDbCompatEngine({
    query: async (text, params) => (await pglite.query<Record<string, unknown>>(text, [...params])).rows,
    transaction: async (work) => {
      const result = await pglite.transaction((transaction) => work({
        query: async (text, params) => (await transaction.query<Record<string, unknown>>(text, [...params])).rows,
      }))
      // A slow commit: the request completes well after the writes.
      await new Promise((resolve) => setTimeout(resolve, 200))
      committedAt = Date.now()
      return result
    },
  })
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('TransactWriteItems', {
      ClientRequestToken: 'slow-commit',
      TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
    })
    const rows = await pglite.query<{ at: number }>(
      `select extract(epoch from completed_at) * 1000 as at from mukuroji_ddb_request_tokens where token = 'slow-commit'`,
    )
    expect(Number(rows.rows[0]?.at)).toBeGreaterThanOrEqual(committedAt - 50)
  } finally {
    await pglite.close()
  }
})

test('answers a retry as a replay while the first request has not set its completion time', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const request = {
      ClientRequestToken: 'pending',
      TransactItems: [{
        Update: {
          TableName: 'ledger',
          Key: { id: { S: 'a' } },
          UpdateExpression: 'ADD amount :one',
          ExpressionAttributeValues: { ':one': { N: '1' } },
        },
      }],
    }
    await engine.execute('TransactWriteItems', request)
    // The state between a commit that took 2 hours and the update of its completion time.
    await pglite.query(`update mukuroji_ddb_request_tokens set written_at = now() - interval '2 hours', completed_at = null`)
    await engine.execute('TransactWriteItems', request)
    const read = await engine.execute('GetItem', { TableName: 'ledger', Key: { id: { S: 'a' } } })
    expect(read.Item).toEqual({ id: { S: 'a' }, amount: { N: '1' } })
  } finally {
    await pglite.close()
  }
})

test('rejects a write planned with two definitions of one table', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  const store = new PostgresItemStore({
    query: async (text, params) => (await pglite.query<Record<string, unknown>>(text, [...params])).rows,
    transaction: (work) => pglite.transaction((transaction) => work({
      query: async (text, params) => (await transaction.query<Record<string, unknown>>(text, [...params])).rows,
    })),
  })
  try {
    await engine.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const stored = await store.readSchema('items')
    // The definition an operation planned before the table was recreated with another key.
    const replaced = parseTableSchema({
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    })

    const write = store.write([{ schema: replaced, itemKey: 'a' }, { schema: stored, itemKey: 'b' }], () => ({ writes: [], result: undefined }))
    await expect(write).rejects.toMatchObject({ errorName: 'ValidationException' })
    // A schema that differs only in its TTL setting still plans the same storage.
    const withTtl = parseTableSchema({ ...stored.definition, TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } })
    await store.write([{ schema: withTtl, itemKey: 'a' }, { schema: stored, itemKey: 'b' }], () => ({ writes: [], result: undefined }))
  } finally {
    await pglite.close()
  }
})

test('rejects a write planned for a table that was created again with the same definition', async () => {
  const pglite = new PGlite()
  const other = openEngine(pglite)
  const store = new PostgresItemStore({
    query: async (text, params) => (await pglite.query<Record<string, unknown>>(text, [...params])).rows,
    transaction: (work) => pglite.transaction((transaction) => work({
      query: async (text, params) => (await transaction.query<Record<string, unknown>>(text, [...params])).rows,
    })),
  })
  const definition = {
    TableName: 'items',
    AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
  }
  try {
    await other.execute('CreateTable', definition)
    const planned = await store.readSchema('items')
    await other.execute('DeleteTable', { TableName: 'items' })
    await other.execute('CreateTable', definition)

    const write = store.write([{ schema: planned, itemKey: 'a' }], () => ({ writes: [], result: undefined }))
    await expect(write).rejects.toMatchObject({ errorName: 'ValidationException' })
  } finally {
    await pglite.close()
  }
})

test('answers a retried transaction as a replay after its table was deleted or created again', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  const definition = {
    TableName: 'ledger',
    AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
  }
  const request = {
    ClientRequestToken: 'lost-response',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
  }
  try {
    await engine.execute('CreateTable', definition)
    await engine.execute('TransactWriteItems', request)
    await engine.execute('DeleteTable', { TableName: 'ledger' })

    expect(await engine.execute('TransactWriteItems', request)).toEqual({})
    await engine.execute('CreateTable', definition)
    expect(await engine.execute('TransactWriteItems', request)).toEqual({})
    // The replay writes nothing to the new table.
    const output = await engine.execute('GetItem', { TableName: 'ledger', Key: { id: { S: 'a' } } })
    expect(output.Item).toBeUndefined()
    await expect(engine.execute('TransactWriteItems', { ...request, TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'b' } } } }] }))
      .rejects.toMatchObject({ errorName: 'IdempotentParameterMismatchException' })
  } finally {
    await pglite.close()
  }
})
