import { createHash } from 'node:crypto'
import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { DynamoDbCompatEngine } from './operations'
import { PostgresItemStore, type PostgresDatabase } from './postgres-store'
import { parseTableSchema, readPrimaryKey } from './table-schema'

/**
 * Opens an engine on an in-process database.
 *
 * @param pglite - Database shared by the engines of one test.
 * @returns A compat engine.
 */
function openEngine(pglite: PGlite): DynamoDbCompatEngine {
  return new DynamoDbCompatEngine(openDatabase(pglite))
}

/**
 * Opens an item store on an in-process database, to plan writes and reads directly.
 *
 * @param pglite - Database shared by the engines of one test.
 * @returns An item store.
 */
function openStore(pglite: PGlite): PostgresItemStore {
  return new PostgresItemStore(openDatabase(pglite))
}

/**
 * Adapts PGlite to the compat layer's database interface.
 *
 * @param pglite - Database.
 * @returns The database interface.
 */
function openDatabase(pglite: PGlite): PostgresDatabase {
  return {
    query: async (text, params) => (await pglite.query<Record<string, unknown>>(text, [...params])).rows,
    transaction: (work) => pglite.transaction((transaction) => work({
      query: async (text, params) => (await transaction.query<Record<string, unknown>>(text, [...params])).rows,
    })),
  }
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
    // The replay saw the committed row, so its window has started.
    const [row] = (await pglite.query<{ completed: boolean }>(`select completed_at is not null as completed from mukuroji_ddb_request_tokens where token = 'pending'`)).rows
    expect(row?.completed).toBe(true)
  } finally {
    await pglite.close()
  }
})

test('starts the window of a token row left without a completion time at the next tokened write', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const request = (token: string, id: string) => ({
      ClientRequestToken: token,
      TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: id } } } }],
    })
    await engine.execute('TransactWriteItems', request('orphan', 'a'))
    // The process stopped after the commit, before it set the completion time.
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = null where token = 'orphan'`)
    await engine.execute('TransactWriteItems', request('other', 'b'))
    const [row] = (await pglite.query<{ completed: boolean }>(`select completed_at is not null as completed from mukuroji_ddb_request_tokens where token = 'orphan'`)).rows
    expect(row?.completed).toBe(true)

    // Once the window has passed, the token can be used for another request.
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = now() - interval '11 minutes' where token = 'orphan'`)
    await engine.execute('TransactWriteItems', request('orphan', 'c'))
    const read = await engine.execute('GetItem', { TableName: 'ledger', Key: { id: { S: 'c' } } })
    expect(read.Item).toEqual({ id: { S: 'c' } })
  } finally {
    await pglite.close()
  }
})

test('starts the window of a token row left without a completion time when another request reuses the token', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const request = (id: string) => ({
      ClientRequestToken: 'orphan',
      TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: id } } } }],
    })
    await engine.execute('TransactWriteItems', request('a'))
    // The process stopped after the commit, before it set the completion time.
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = null`)
    await expect(engine.execute('TransactWriteItems', request('b'))).rejects.toMatchObject({ errorName: 'IdempotentParameterMismatchException' })
    const [row] = (await pglite.query<{ completed: boolean }>(`select completed_at is not null as completed from mukuroji_ddb_request_tokens`)).rows
    expect(row?.completed).toBe(true)
  } finally {
    await pglite.close()
  }
})

test('starts only the window of the token row generation a replay saw', async () => {
  const pglite = new PGlite()
  const database = openDatabase(pglite)
  let reuseAfterRead = false
  const engine = new DynamoDbCompatEngine({
    ...database,
    query: async (text, params) => {
      const rows = await database.query(text, params)
      if (reuseAfterRead && text.startsWith('select fingerprint, generation from mukuroji_ddb_request_tokens')) {
        reuseAfterRead = false
        // Another request reused the token between this read and the stamp.
        await pglite.query(`update mukuroji_ddb_request_tokens set generation = 'later', completed_at = null`)
      }
      return rows
    },
  })
  const request = {
    ClientRequestToken: 'reused',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
  }
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('TransactWriteItems', request)
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = null`)
    reuseAfterRead = true
    expect(await engine.execute('TransactWriteItems', request)).toEqual({})
    expect(reuseAfterRead).toBe(false)
    const [row] = (await pglite.query<{ completed: boolean }>(`select completed_at is not null as completed from mukuroji_ddb_request_tokens`)).rows
    expect(row?.completed).toBe(false)
  } finally {
    await pglite.close()
  }
})

test('keeps a row another request reclaimed live while its owner is still finishing', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const request = {
      ClientRequestToken: 'slow-owner',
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
    // The owner committed but has not set its completion time yet.
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = null`)
    await engine.execute('TransactWriteItems', {
      ClientRequestToken: 'other',
      TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'b' } } } }],
    })
    // 15 minutes later the owner is still finishing, and the caller retries.
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = completed_at - interval '15 minutes' where token = 'slow-owner'`)
    expect(await engine.execute('TransactWriteItems', request)).toEqual({})
    const read = await engine.execute('GetItem', { TableName: 'ledger', Key: { id: { S: 'a' } } })
    expect(read.Item).toEqual({ id: { S: 'a' }, amount: { N: '1' } })
  } finally {
    await pglite.close()
  }
})

test('moves a completion time set by another request to the end of the request itself', async () => {
  const pglite = new PGlite()
  const database = openDatabase(pglite)
  let stampEarly = true
  const engine = new DynamoDbCompatEngine({
    ...database,
    query: async (text, params) => {
      // The request's own completion update, after its commit.
      if (stampEarly && text.includes('where token = $1 and generation = $2') && !text.includes('completed_at is null')) {
        stampEarly = false
        // Another request saw the committed row and gave it the provisional time an hour ahead.
        await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = clock_timestamp() + interval '50 minutes'`)
      }
      return await database.query(text, params)
    },
  })
  const request = {
    ClientRequestToken: 'stamped-early',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
  }
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('TransactWriteItems', request)
    expect(stampEarly).toBe(false)
    // The owner's own end replaces the provisional time.
    const [row] = (await pglite.query<{ own: boolean }>(`select completed_at between clock_timestamp() - interval '1 minute' and clock_timestamp() as own from mukuroji_ddb_request_tokens`)).rows
    expect(row?.own).toBe(true)
  } finally {
    await pglite.close()
  }
})

test('rejects a write planned with two definitions of one table', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  const store = openStore(pglite)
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

    const write = store.write([{ schema: stored, itemKey: 'a' }, { schema: replaced, itemKey: 'b' }], () => ({ writes: [], result: undefined }))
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
  const store = openStore(pglite)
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

test('answers ListTables in pages with LastEvaluatedTableName', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    for (const name of ['a-table', 'b-table', 'c-table']) {
      await engine.execute('CreateTable', {
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      })
    }
    expect(await engine.execute('ListTables', { Limit: 2 })).toEqual({ TableNames: ['a-table', 'b-table'], LastEvaluatedTableName: 'b-table' })
    expect(await engine.execute('ListTables', { Limit: 2, ExclusiveStartTableName: 'b-table' })).toEqual({ TableNames: ['c-table'] })
    expect(await engine.execute('ListTables', {})).toEqual({ TableNames: ['a-table', 'b-table', 'c-table'] })
    await expect(engine.execute('ListTables', { Limit: 101 })).rejects.toMatchObject({ errorName: 'ValidationException' })
  } finally {
    await pglite.close()
  }
})

test('keeps a table named __proto__ in BatchGetItem responses and unprocessed keys', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: '__proto__',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    // 41 items of about 400 KB pass the 16 MB response limit, so some keys stay unprocessed.
    // The request has no projection, so the test does not depend on whether DynamoDB measures the
    // limit before or after projecting.
    const filler = 'x'.repeat(400 * 1024 - 100)
    const keys = Array.from({ length: 41 }, (_, position) => ({ id: { S: `item-${String(position).padStart(2, '0')}` } }))
    for (const key of keys) await engine.execute('PutItem', { TableName: '__proto__', Item: { ...key, filler: { S: filler } } })

    // A computed key makes __proto__ an own property, as JSON.parse of a request body does.
    const output = await engine.execute('BatchGetItem', { RequestItems: { ['__proto__']: { Keys: keys } } })
    const responses: unknown = output.Responses
    const unprocessed: unknown = output.UnprocessedKeys
    const returned: unknown = typeof responses === 'object' && responses !== null && Object.hasOwn(responses, '__proto__') ? Reflect.get(responses, '__proto__') : undefined
    const left: unknown = typeof unprocessed === 'object' && unprocessed !== null && Object.hasOwn(unprocessed, '__proto__') ? Reflect.get(unprocessed, '__proto__') : undefined
    expect(Array.isArray(returned) && returned.length > 0).toBe(true)
    const leftKeys: unknown = typeof left === 'object' && left !== null ? Reflect.get(left, 'Keys') : undefined
    expect(Array.isArray(returned) && Array.isArray(leftKeys) && returned.length + leftKeys.length).toBe(keys.length)
  } finally {
    await pglite.close()
  }
})

test('rejects a projection of attributes a global index does not project', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    await engine.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }, { AttributeName: 'status', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [{
        IndexName: 'StatusIndex',
        KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['title'] },
      }],
    })
    await engine.execute('PutItem', { TableName: 'items', Item: { id: { S: 'a' }, status: { S: 'open' }, title: { S: 't' }, memo: { S: 'm' } } })
    const query = (projection: string) => engine.execute('Query', {
      TableName: 'items',
      IndexName: 'StatusIndex',
      KeyConditionExpression: '#status = :status',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':status': { S: 'open' } },
      ProjectionExpression: projection,
    })

    await expect(query('memo')).rejects.toMatchObject({ errorName: 'ValidationException' })
    expect((await query('id, title')).Items).toEqual([{ id: { S: 'a' }, title: { S: 't' } }])
  } finally {
    await pglite.close()
  }
})

test('counts an item and its local index entry together against 400 KB', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  const table = (name: string, local: boolean) => ({
    TableName: name,
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }, { AttributeName: 'at', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    ...(local ? {
      LocalSecondaryIndexes: [{
        IndexName: 'AtIndex',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'at', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'ALL' },
      }],
    } : {}),
  })
  const item = { pk: { S: 'p' }, sk: { S: 's' }, at: { S: '2026' }, body: { S: 'x'.repeat(250 * 1024) } }
  try {
    await engine.execute('CreateTable', table('plain', false))
    await engine.execute('CreateTable', table('indexed', true))

    await engine.execute('PutItem', { TableName: 'plain', Item: item })
    await expect(engine.execute('PutItem', { TableName: 'indexed', Item: item })).rejects.toMatchObject({ errorName: 'ValidationException' })
    // Without the local index key the item has no entry there and fits.
    const { at: _at, ...withoutIndexKey } = item
    await engine.execute('PutItem', { TableName: 'indexed', Item: withoutIndexKey })

    // Two local indexes: each pair fits, but the item and both entries together do not.
    await engine.execute('CreateTable', {
      ...table('two-indexes', true),
      AttributeDefinitions: [...table('two-indexes', true).AttributeDefinitions, { AttributeName: 'due', AttributeType: 'S' }],
      LocalSecondaryIndexes: [
        { IndexName: 'AtIndex', KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'at', KeyType: 'RANGE' }], Projection: { ProjectionType: 'ALL' } },
        { IndexName: 'DueIndex', KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'due', KeyType: 'RANGE' }], Projection: { ProjectionType: 'ALL' } },
      ],
    })
    const both = { ...item, due: { S: '2027' }, body: { S: 'x'.repeat(150 * 1024) } }
    await expect(engine.execute('PutItem', { TableName: 'two-indexes', Item: both })).rejects.toMatchObject({ errorName: 'ValidationException' })
    await expect(engine.execute('TransactWriteItems', { TransactItems: [{ Put: { TableName: 'two-indexes', Item: both } }] }))
      .rejects.toMatchObject({ errorName: 'TransactionCanceledException', cancellationReasons: [{ Code: 'ValidationError' }] })
  } finally {
    await pglite.close()
  }
})

test('does not answer a read planned with a table definition that was replaced', async () => {
  const pglite = new PGlite()
  const other = openEngine(pglite)
  const store = openStore(pglite)
  try {
    await other.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const planned = await store.readSchema('items')
    await other.execute('DeleteTable', { TableName: 'items' })
    await other.execute('CreateTable', {
      TableName: 'items',
      AttributeDefinitions: [{ AttributeName: 'code', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'code', KeyType: 'HASH' }],
    })
    await other.execute('PutItem', { TableName: 'items', Item: { code: { S: 'x' } } })

    const itemKey = readPrimaryKey(planned, { id: { S: 'x' } }, true).itemKey
    await expect(store.getItems(planned, [itemKey])).rejects.toMatchObject({ errorName: 'ValidationException' })
    await expect(store.getItemSizes(planned, [itemKey])).rejects.toMatchObject({ errorName: 'ValidationException' })
  } finally {
    await pglite.close()
  }
})

test('replays a committed request in the lock before checking its tables', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  const store = openStore(pglite)
  const request = {
    ClientRequestToken: 'checked-in-lock',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
  }
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const planned = await store.readSchema('ledger')
    await engine.execute('TransactWriteItems', request)
    await engine.execute('DeleteTable', { TableName: 'ledger' })

    // A retry planned before the table was deleted reaches the lock afterwards.
    const fingerprint = createHash('sha256').update(JSON.stringify(request.TransactItems)).digest('hex')
    const result = await store.write(
      [{ schema: planned, itemKey: readPrimaryKey(planned, { id: { S: 'a' } }, true).itemKey }],
      () => ({ writes: [], result: 'written' }),
      { token: request.ClientRequestToken, fingerprint, replay: () => 'replayed' },
    )
    expect(result).toBe('replayed')
  } finally {
    await pglite.close()
  }
})

test('starts the window of a committed token row a mismatched request finds inside its lock', async () => {
  const pglite = new PGlite()
  const database = openDatabase(pglite)
  let hideTokenOnce = false
  // The mismatched request checks the token before the first request commits.
  const engine = new DynamoDbCompatEngine({
    ...database,
    query: async (text, params) => {
      if (hideTokenOnce && text.includes('mukuroji_ddb_request_tokens where token')) {
        hideTokenOnce = false
        return []
      }
      return await database.query(text, params)
    },
  })
  const request = (id: string) => ({
    ClientRequestToken: 'raced',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: id } } } }],
  })
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('TransactWriteItems', request('a'))
    // The first request's process stopped after the commit, before it set the completion time.
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = null`)

    hideTokenOnce = true
    await expect(engine.execute('TransactWriteItems', request('b'))).rejects.toMatchObject({ errorName: 'IdempotentParameterMismatchException' })
    expect(hideTokenOnce).toBe(false)
    const [row] = (await pglite.query<{ completed: boolean }>(`select completed_at is not null as completed from mukuroji_ddb_request_tokens`)).rows
    expect(row?.completed).toBe(true)
    const read = await engine.execute('GetItem', { TableName: 'ledger', Key: { id: { S: 'b' } } })
    expect(read.Item).toBeUndefined()
  } finally {
    await pglite.close()
  }
})

test('answers a mismatched token with the mismatch error even when stamping the committed row fails', async () => {
  const pglite = new PGlite()
  const database = openDatabase(pglite)
  const engine = new DynamoDbCompatEngine({
    ...database,
    query: async (text, params) => {
      if (text.includes('where token = $1 and generation = $2 and completed_at is null')) throw new Error('stamp failed')
      return await database.query(text, params)
    },
  })
  const request = (id: string) => ({
    ClientRequestToken: 'unstamped',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: id } } } }],
  })
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('TransactWriteItems', request('a'))
    await pglite.query(`update mukuroji_ddb_request_tokens set completed_at = null`)
    await expect(engine.execute('TransactWriteItems', request('b'))).rejects.toMatchObject({ errorName: 'IdempotentParameterMismatchException' })
  } finally {
    await pglite.close()
  }
})

test('adds the generation column to a token table created without it', async () => {
  const pglite = new PGlite()
  const engine = openEngine(pglite)
  try {
    // The token table as an earlier version of the compat layer created it.
    await pglite.query(`create table mukuroji_ddb_request_tokens (
      token text primary key,
      fingerprint text not null,
      written_at timestamptz not null,
      completed_at timestamptz
    )`)
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    const request = {
      ClientRequestToken: 'migrated',
      TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
    }
    await engine.execute('TransactWriteItems', request)
    expect(await engine.execute('TransactWriteItems', request)).toEqual({})
  } finally {
    await pglite.close()
  }
})

test('replays a retry whose planning failed after the first request committed', async () => {
  const pglite = new PGlite()
  const database = openDatabase(pglite)
  let hideTokenOnce = false
  // The first token check of the retry runs before the first request commits.
  const engine = new DynamoDbCompatEngine({
    ...database,
    query: async (text, params) => {
      if (hideTokenOnce && text.includes('mukuroji_ddb_request_tokens where token')) {
        hideTokenOnce = false
        return []
      }
      return await database.query(text, params)
    },
  })
  const request = {
    ClientRequestToken: 'planned-late',
    TransactItems: [{ Put: { TableName: 'ledger', Item: { id: { S: 'a' } } } }],
  }
  try {
    await engine.execute('CreateTable', {
      TableName: 'ledger',
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    })
    await engine.execute('TransactWriteItems', request)
    await engine.execute('DeleteTable', { TableName: 'ledger' })

    hideTokenOnce = true
    expect(await engine.execute('TransactWriteItems', request)).toEqual({})
    expect(hideTokenOnce).toBe(false)
  } finally {
    await pglite.close()
  }
})
