import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { DynamoDbCompatEngine } from './operations'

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
