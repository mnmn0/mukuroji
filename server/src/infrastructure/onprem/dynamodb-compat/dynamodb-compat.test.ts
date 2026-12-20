// Runs on the compat layer by default and on Floci with MUKUROJI_DYNAMODB_TEST_BACKEND=floci,
// so every expectation here is checked against an emulator of real DynamoDB as well.
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { BatchWriteItemCommand, CreateTableCommand, DeleteTableCommand, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { normalizeNumber } from './attribute-value'
import { openDynamoDbTestBackend, type DynamoDbTestBackend } from './dynamodb-test-backend'

let backend: DynamoDbTestBackend
let ordersTable: string
let ledgerTable: string

beforeAll(async () => {
  backend = await openDynamoDbTestBackend()
  ordersTable = `${backend.tablePrefix}orders`
  ledgerTable = `${backend.tablePrefix}ledger`
  await backend.client.send(new CreateTableCommand({
    TableName: ordersTable,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
      { AttributeName: 'status', AttributeType: 'S' },
      { AttributeName: 'amount', AttributeType: 'N' },
    ],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    LocalSecondaryIndexes: [{
      IndexName: 'AmountLocalIndex',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'amount', KeyType: 'RANGE' }],
      Projection: { ProjectionType: 'KEYS_ONLY' },
    }],
    GlobalSecondaryIndexes: [{
      IndexName: 'StatusAmountIndex',
      KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }, { AttributeName: 'amount', KeyType: 'RANGE' }],
      Projection: { ProjectionType: 'ALL' },
    }],
  }))
  await backend.client.send(new CreateTableCommand({
    TableName: ledgerTable,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
  }))
})

afterAll(async () => {
  for (const table of [ordersTable, ledgerTable]) {
    await backend.client.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined)
  }
  await backend.close()
})

/**
 * Reads the error name and cancellation codes of a rejected call.
 *
 * @param promise - Call expected to fail.
 * @returns The error name and, for a cancelled transaction, the reason codes.
 */
async function failure(promise: Promise<unknown>): Promise<{ name: string, codes?: string[] }> {
  try {
    await promise
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : String(error)
    const reasons: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'CancellationReasons') : undefined
    return Array.isArray(reasons)
      ? { name, codes: reasons.map((reason: unknown) => String(Reflect.get(Object(reason), 'Code'))) }
      : { name }
  }
  throw new Error('Expected the call to fail')
}

test('puts and gets nested values exactly, and a create condition rejects the second put', async () => {
  const item = {
    pk: 'customer#1',
    sk: 'order#001',
    status: 'open',
    amount: 12.5,
    details: { tags: new Set(['a', 'b']), lines: [{ sku: 'x', qty: 2 }], note: null, gift: false },
  }
  const documentClient = backend.documentClient
  await documentClient.send(new PutCommand({ TableName: ordersTable, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }))

  const read = await documentClient.send(new GetCommand({ TableName: ordersTable, Key: { pk: 'customer#1', sk: 'order#001' } }))
  expect(read.Item).toEqual(item)
  const projected = await documentClient.send(new GetCommand({
    TableName: ordersTable,
    Key: { pk: 'customer#1', sk: 'order#001' },
    ProjectionExpression: '#s, details.#lines',
    ExpressionAttributeNames: { '#s': 'status', '#lines': 'lines' },
  }))
  expect(projected.Item).toEqual({ status: 'open', details: { lines: [{ sku: 'x', qty: 2 }] } })

  expect(await failure(documentClient.send(new PutCommand({
    TableName: ordersTable,
    Item: item,
    ConditionExpression: 'attribute_not_exists(pk)',
  })))).toEqual({ name: 'ConditionalCheckFailedException' })
})

test('applies SET, ADD, REMOVE, and list_append in one update and returns the new item', async () => {
  const key = { pk: 'customer#2', sk: 'order#001' }
  await backend.documentClient.send(new PutCommand({
    TableName: ordersTable,
    Item: { ...key, status: 'open', amount: 3, revision: 1, history: ['created'], obsolete: 'x' },
  }))

  const updated = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET #s = :closed, history = list_append(history, :event), firstClosedAt = if_not_exists(firstClosedAt, :now), amount = amount - :refund ADD revision :one REMOVE obsolete',
    ConditionExpression: 'revision = :expected AND #s IN (:open, :held)',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':closed': 'closed', ':event': ['closed'], ':now': '2026-12-15T00:00:00Z', ':refund': 0.25,
      ':one': 1, ':expected': 1, ':open': 'open', ':held': 'held',
    },
    ReturnValues: 'ALL_NEW',
  }))
  expect(updated.Attributes).toEqual({
    ...key, status: 'closed', amount: 2.75, revision: 2, history: ['created', 'closed'], firstClosedAt: '2026-12-15T00:00:00Z',
  })

  expect(await failure(backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET amount = :amount',
    ConditionExpression: 'revision = :expected',
    ExpressionAttributeValues: { ':amount': 1, ':expected': 1 },
  })))).toEqual({ name: 'ConditionalCheckFailedException' })
})

// DynamoDB resolves every list index against the item before the update (moto models the same).
// Floci 1.5.33 removes them one after another instead, so this expectation does not hold there.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('removes several list elements by their positions before the update', async () => {
  const key = { pk: 'customer#5', sk: 'order#001' }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, steps: ['a', 'b', 'c', 'd'] } }))
  const updated = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'REMOVE steps[1], steps[2]',
    ReturnValues: 'ALL_NEW',
  }))
  expect(updated.Attributes?.steps).toEqual(['a', 'd'])
})

// Floci 1.5.33 pads the list with NULL elements; DynamoDB appends without padding.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('appends list elements set past the end in index order', async () => {
  const key = { pk: 'customer#5', sk: 'order#002' }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, steps: ['a'] } }))
  const updated = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET steps[5] = :later, steps[3] = :earlier',
    ExpressionAttributeValues: { ':later': 'later', ':earlier': 'earlier' },
    ReturnValues: 'ALL_NEW',
  }))
  expect(updated.Attributes?.steps).toEqual(['a', 'earlier', 'later'])
})

test('stores and reads keys at DynamoDB key size limits', async () => {
  // Hex text of random bytes does not compress, so the store must not repeat it in index tuples.
  const key = { pk: randomBytes(1024).toString('hex'), sk: randomBytes(512).toString('hex') }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, note: 'large key' } }))
  const read = await backend.documentClient.send(new GetCommand({ TableName: ordersTable, Key: key }))
  expect(read.Item?.note).toBe('large key')
  const page = await backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk and sk = :sk',
    ExpressionAttributeValues: { ':pk': key.pk, ':sk': key.sk },
  }))
  expect(page.Items?.map((item) => item.note)).toEqual(['large key'])
})

// Floci 1.5.33 accepts oversized keys; DynamoDB rejects them.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects keys larger than DynamoDB key size limits', async () => {
  const key = { pk: randomBytes(1024).toString('hex'), sk: randomBytes(512).toString('hex') }
  const tooLongHash = backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { pk: `${key.pk}a`, sk: 'small' } }))
  expect((await failure(tooLongHash)).name).toBe('ValidationException')
  const tooLongRange = backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { pk: 'small', sk: `${key.sk}a` } }))
  expect((await failure(tooLongRange)).name).toBe('ValidationException')
})

test('stops a page at about 1 MB of items and continues from LastEvaluatedKey', async () => {
  const pk = 'customer#large-items'
  const payload = 'x'.repeat(350 * 1024)
  for (const sk of ['a', 'b', 'c', 'd']) {
    await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { pk, sk, payload } }))
  }
  const first = await backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': pk },
    ProjectionExpression: 'sk',
  }))
  expect(first.Items?.length).toBeLessThan(4)
  expect(first.LastEvaluatedKey).toBeDefined()
  const rest = await backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': pk },
    ProjectionExpression: 'sk',
    ExclusiveStartKey: first.LastEvaluatedKey,
  }))
  expect([...(first.Items ?? []), ...(rest.Items ?? [])].map((item) => item.sk)).toEqual(['a', 'b', 'c', 'd'])
})

// Floci 1.5.33 returns whole top-level attributes for UPDATED_*; DynamoDB returns only the updated paths.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('returns only the updated document paths', async () => {
  const key = { pk: 'customer#5', sk: 'order#003' }
  await backend.documentClient.send(new PutCommand({
    TableName: ordersTable,
    Item: { ...key, details: { a: 1, b: 2 }, steps: ['x', 'y', 'z'] },
  }))
  const updatedNew = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET details.a = :a, steps[2] = :step',
    ExpressionAttributeValues: { ':a': 10, ':step': 'last' },
    ReturnValues: 'UPDATED_NEW',
  }))
  expect(updatedNew.Attributes).toEqual({ details: { a: 10 }, steps: ['last'] })
  const updatedOld = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET details.c = :c',
    ExpressionAttributeValues: { ':c': 3 },
    ReturnValues: 'UPDATED_OLD',
  }))
  expect(updatedOld.Attributes).toBeUndefined()
  const appended = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET steps[9] = :step REMOVE steps[0]',
    ExpressionAttributeValues: { ':step': 'appended' },
    ReturnValues: 'UPDATED_NEW',
  }))
  expect(appended.Attributes).toEqual({ steps: ['appended'] })
  const stored = await backend.documentClient.send(new GetCommand({ TableName: ordersTable, Key: key }))
  expect(stored.Item?.steps).toEqual(['y', 'last', 'appended'])
})

// Floci 1.5.33 removes list elements one after another, like the flat case above.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('removes nested list elements by their positions before the update', async () => {
  const key = { pk: 'customer#5', sk: 'order#005' }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, groups: [['a'], ['b'], ['c']] } }))
  const updated = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'REMOVE #groups[0], #groups[1][0]',
    ExpressionAttributeNames: { '#groups': 'groups' },
    ReturnValues: 'ALL_NEW',
  }))
  expect(updated.Attributes?.groups).toEqual([[], ['c']])
})

test('projects nested members and list elements by index', async () => {
  const key = { pk: 'customer#5', sk: 'order#004' }
  await backend.documentClient.send(new PutCommand({
    TableName: ordersTable,
    Item: { ...key, details: { a: 1, b: 2 }, steps: ['x', 'y', 'last'] },
  }))
  const projected = await backend.documentClient.send(new GetCommand({
    TableName: ordersTable,
    Key: key,
    ProjectionExpression: 'steps[2], details.b',
  }))
  expect(projected.Item).toEqual({ steps: ['last'], details: { b: 2 } })
  // Floci 1.5.33 keeps only one element per list; DynamoDB keeps every projected index in order.
  if (process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci') return
  const elements = await backend.documentClient.send(new GetCommand({
    TableName: ordersTable,
    Key: key,
    ProjectionExpression: 'steps[2], steps[0]',
  }))
  expect(elements.Item).toEqual({ steps: ['x', 'last'] })
})

test('stores numbers across DynamoDB magnitude range and rejects numbers outside it', async () => {
  const smallest = '1E-130'
  const largest = '9.9999999999999999999999999999999999999E+125'
  await backend.client.send(new PutItemCommand({
    TableName: ledgerTable,
    Item: { id: { S: 'number-range' }, smallest: { N: smallest }, largest: { N: largest } },
  }))
  const read = await backend.client.send(new GetItemCommand({ TableName: ledgerTable, Key: { id: { S: 'number-range' } } }))
  // Compared as exact decimals: every one of the 38 digits must come back.
  expect(normalizeNumber(read.Item?.smallest?.N ?? '0')).toBe(normalizeNumber(smallest))
  expect(normalizeNumber(read.Item?.largest?.N ?? '0')).toBe(normalizeNumber(largest))
  for (const outside of ['1E+126', '1E-131', '1e100000000']) {
    const put = backend.client.send(new PutItemCommand({ TableName: ledgerTable, Item: { id: { S: 'number-outside' }, value: { N: outside } } }))
    expect((await failure(put)).name).toBe('ValidationException')
  }
})

// Floci 1.5.33 does not check index key types; DynamoDB does.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('checks a present secondary index key even when the other index key is missing', async () => {
  const put = backend.client.send(new PutItemCommand({
    TableName: ordersTable,
    Item: { pk: { S: 'customer#6' }, sk: { S: 'order#001' }, status: { N: '1' } },
  }))
  expect((await failure(put)).name).toBe('ValidationException')
})

// Floci 1.5.33 returns every item without the 16 MB limit; DynamoDB stops at it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('returns the keys past 16 MB of a batch read as UnprocessedKeys', async () => {
  const payload = 'x'.repeat(380 * 1024)
  const keys = Array.from({ length: 45 }, (_, index) => ({ id: `batch-large-${String(index).padStart(2, '0')}` }))
  for (const key of keys) {
    await backend.documentClient.send(new PutCommand({ TableName: ledgerTable, Item: { ...key, payload } }))
  }
  const first = await backend.documentClient.send(new BatchGetCommand({
    RequestItems: { [ledgerTable]: { Keys: keys, ProjectionExpression: 'id' } },
  }))
  const read = first.Responses?.[ledgerTable] ?? []
  const left = first.UnprocessedKeys?.[ledgerTable]?.Keys ?? []
  expect(read.length).toBeGreaterThan(0)
  expect(left.length).toBeGreaterThan(0)
  expect(read.length + left.length).toBe(keys.length)
  const rest = await backend.documentClient.send(new BatchGetCommand({
    RequestItems: { [ledgerTable]: { Keys: left, ProjectionExpression: 'id' } },
  }))
  const ids = [...read, ...(rest.Responses?.[ledgerTable] ?? [])].map((item) => String(item.id)).sort()
  expect(ids).toEqual(keys.map((key) => key.id))
  // Later scans of this table read in 1 MB pages, so the large items are removed again.
  for (let start = 0; start < keys.length; start += 25) {
    await backend.documentClient.send(new BatchWriteCommand({
      RequestItems: { [ledgerTable]: keys.slice(start, start + 25).map((key) => ({ DeleteRequest: { Key: key } })) },
    }))
  }
})

// Floci 1.5.33 counts characters; DynamoDB measures strings in UTF-8 bytes.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('measures string size() in UTF-8 bytes', async () => {
  await backend.documentClient.send(new PutCommand({ TableName: ledgerTable, Item: { id: 'utf8-size', value: 'é' } }))
  const update = backend.documentClient.send(new UpdateCommand({
    TableName: ledgerTable,
    Key: { id: 'utf8-size' },
    UpdateExpression: 'SET checked = :yes',
    ConditionExpression: 'size(#value) = :two',
    ExpressionAttributeNames: { '#value': 'value' },
    ExpressionAttributeValues: { ':yes': true, ':two': 2 },
    ReturnValues: 'ALL_NEW',
  }))
  expect((await update).Attributes?.checked).toBe(true)
})

test('reads non-projected attributes through a local index when the request asks for them', async () => {
  const pk = 'customer#7'
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { pk, sk: 'order#001', amount: 5, note: 'from the table' } }))
  const query = (extra: Record<string, unknown>) => backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    IndexName: 'AmountLocalIndex',
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': pk },
    ...extra,
  }))
  expect((await query({})).Items).toEqual([{ pk, sk: 'order#001', amount: 5 }])
  expect((await query({ Select: 'ALL_ATTRIBUTES' })).Items).toEqual([{ pk, sk: 'order#001', amount: 5, note: 'from the table' }])
  expect((await query({ ProjectionExpression: 'note' })).Items).toEqual([{ note: 'from the table' }])
})

// Floci 1.5.33 applies ADD to a string attribute; DynamoDB rejects the operand type.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('cancels a transaction with ValidationError when an update does not fit the stored item', async () => {
  await backend.documentClient.send(new PutCommand({ TableName: ledgerTable, Item: { id: 'text-amount', amount: 'not a number' } }))
  const transaction = backend.documentClient.send(new TransactWriteCommand({
    TransactItems: [
      { Put: { TableName: ledgerTable, Item: { id: 'transaction-validation' } } },
      { Update: { TableName: ledgerTable, Key: { id: 'text-amount' }, UpdateExpression: 'ADD amount :one', ExpressionAttributeValues: { ':one': 1 } } },
    ],
  }))
  expect(await failure(transaction)).toEqual({ name: 'TransactionCanceledException', codes: ['None', 'ValidationError'] })
  const untouched = await backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'transaction-validation' } }))
  expect(untouched.Item).toBeUndefined()
})

test('rejects a transaction that writes more than 4 MB', async () => {
  const payload = 'x'.repeat(380 * 1024)
  const transaction = backend.documentClient.send(new TransactWriteCommand({
    TransactItems: Array.from({ length: 11 }, (_, index) => ({
      Put: { TableName: ledgerTable, Item: { id: `transaction-large-${index}`, payload } },
    })),
  }))
  expect((await failure(transaction)).name).toBe('ValidationException')
})

test('treats an absent attribute named like an object property as absent', async () => {
  await backend.client.send(new PutItemCommand({
    TableName: ledgerTable,
    Item: { id: { S: 'constructor-check' }, toString: { S: 'stored' } },
    ConditionExpression: 'attribute_not_exists(#constructor)',
    ExpressionAttributeNames: { '#constructor': 'constructor' },
  }))
  const read = await backend.client.send(new GetItemCommand({ TableName: ledgerTable, Key: { id: { S: 'constructor-check' } } }))
  expect(Object.entries(read.Item ?? {}).sort()).toEqual([['id', { S: 'constructor-check' }], ['toString', { S: 'stored' }]])
})

test('replays a transaction retried with the same ClientRequestToken without writing again', async () => {
  const send = (amount: number) => backend.documentClient.send(new TransactWriteCommand({
    ClientRequestToken: `token-${backend.tablePrefix}`,
    TransactItems: [{
      Update: {
        TableName: ledgerTable,
        Key: { id: 'retried' },
        UpdateExpression: 'ADD amount :amount',
        ExpressionAttributeValues: { ':amount': amount },
      },
    }],
  }))
  await send(5)
  await send(5)
  const read = await backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'retried' } }))
  expect(read.Item?.amount).toBe(5)
  expect(await failure(send(6))).toEqual({ name: 'IdempotentParameterMismatchException' })
})

test('queries a table and a sparse index in key order with ranges, filters, and pages', async () => {
  const pk = 'customer#3'
  const amounts = [5, 40, 12, 100, 7]
  for (const [index, amount] of amounts.entries()) {
    await backend.documentClient.send(new PutCommand({
      TableName: ordersTable,
      Item: { pk, sk: `order#${String(index).padStart(3, '0')}`, amount, ...(index === 4 ? {} : { status: 'paid' }) },
    }))
  }

  const prefix = await backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': pk, ':prefix': 'order#00' },
    ScanIndexForward: false,
  }))
  expect(prefix.Items?.map((item) => item.sk)).toEqual(['order#004', 'order#003', 'order#002', 'order#001', 'order#000'])

  const descending: unknown[] = []
  let descendingStart: Record<string, unknown> | undefined
  do {
    const page = await backend.documentClient.send(new QueryCommand({
      TableName: ordersTable,
      KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
      ExpressionAttributeValues: { ':pk': pk, ':from': 'order#001', ':to': 'order#003' },
      ScanIndexForward: false,
      Limit: 2,
      ExclusiveStartKey: descendingStart,
    }))
    descending.push(...(page.Items ?? []).map((item) => item.sk))
    descendingStart = page.LastEvaluatedKey
  } while (descendingStart)
  expect(descending).toEqual(['order#003', 'order#002', 'order#001'])

  const pages: number[][] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await backend.documentClient.send(new QueryCommand({
      TableName: ordersTable,
      IndexName: 'StatusAmountIndex',
      KeyConditionExpression: '#s = :paid AND amount BETWEEN :low AND :high',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':paid': 'paid', ':low': 6, ':high': 1000 },
      Limit: 2,
      ExclusiveStartKey: startKey,
    }))
    pages.push((page.Items ?? []).map((item) => Number(item.amount)))
    startKey = page.LastEvaluatedKey
  } while (startKey)
  expect(pages.flat()).toEqual([12, 40, 100])
  expect(await failure(backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    IndexName: 'StatusAmountIndex',
    KeyConditionExpression: '#s = :paid',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':paid': 'paid' },
    ConsistentRead: true,
  })))).toEqual({ name: 'ValidationException' })

  const filtered = await backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk',
    FilterExpression: 'amount > :min',
    ExpressionAttributeValues: { ':pk': pk, ':min': 10 },
    Limit: 2,
  }))
  expect({ count: filtered.Count, scanned: filtered.ScannedCount, items: filtered.Items?.map((item) => item.amount) })
    .toEqual({ count: 1, scanned: 2, items: [40] })
})

test('commits a transaction across two tables together, and writes nothing when one condition fails', async () => {
  const orderKey = { pk: 'customer#4', sk: 'order#001' }
  await backend.documentClient.send(new TransactWriteCommand({
    TransactItems: [
      { Put: { TableName: ordersTable, Item: { ...orderKey, amount: 10 }, ConditionExpression: 'attribute_not_exists(pk)' } },
      { Put: { TableName: ledgerTable, Item: { id: 'entry#1', amount: 10 }, ConditionExpression: 'attribute_not_exists(id)' } },
    ],
  }))

  const cancelled = await failure(backend.documentClient.send(new TransactWriteCommand({
    TransactItems: [
      { Update: { TableName: ordersTable, Key: orderKey, UpdateExpression: 'SET amount = :amount', ExpressionAttributeValues: { ':amount': 99 } } },
      { Put: { TableName: ledgerTable, Item: { id: 'entry#2', amount: 99 } } },
      { ConditionCheck: { TableName: ledgerTable, Key: { id: 'entry#1' }, ConditionExpression: 'amount = :expected', ExpressionAttributeValues: { ':expected': 11 } } },
    ],
  })))
  expect(cancelled).toEqual({ name: 'TransactionCanceledException', codes: ['None', 'None', 'ConditionalCheckFailed'] })

  const order = await backend.documentClient.send(new GetCommand({ TableName: ordersTable, Key: orderKey }))
  const entry = await backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'entry#2' } }))
  expect({ amount: order.Item?.amount, entry: entry.Item }).toEqual({ amount: 10, entry: undefined })
})

test('serializes concurrent writes to one item and lets only one create win', async () => {
  await Promise.all(Array.from({ length: 10 }, () => backend.documentClient.send(new UpdateCommand({
    TableName: ledgerTable,
    Key: { id: 'counter' },
    UpdateExpression: 'ADD lastNumber :one',
    ExpressionAttributeValues: { ':one': 1 },
  }))))
  const counter = await backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'counter' } }))
  expect(counter.Item?.lastNumber).toBe(10)

  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => backend.documentClient.send(new TransactWriteCommand({
    TransactItems: [
      { Put: { TableName: ledgerTable, Item: { id: 'unique', writer: index }, ConditionExpression: 'attribute_not_exists(id)' } },
      { Put: { TableName: ledgerTable, Item: { id: `unique-audit#${index}` } } },
    ],
  }))))
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  const audits = await backend.documentClient.send(new ScanCommand({
    TableName: ledgerTable,
    FilterExpression: 'begins_with(id, :prefix)',
    ExpressionAttributeValues: { ':prefix': 'unique-audit#' },
  }))
  expect(audits.Items).toHaveLength(1)
})

test('writes and reads in batches', async () => {
  await backend.documentClient.send(new BatchWriteCommand({
    RequestItems: {
      [ledgerTable]: [
        { PutRequest: { Item: { id: 'batch#1', value: 1 } } },
        { PutRequest: { Item: { id: 'batch#2', value: 2 } } },
      ],
    },
  }))
  const read = await backend.documentClient.send(new BatchGetCommand({
    RequestItems: { [ledgerTable]: { Keys: [{ id: 'batch#1' }, { id: 'batch#2' }, { id: 'batch#missing' }] } },
  }))
  expect(read.Responses?.[ledgerTable]?.map((item) => item.value).sort()).toEqual([1, 2])
})

test('rejects reserved words, unused placeholders, and updates of key attributes like DynamoDB', async () => {
  expect(await failure(backend.documentClient.send(new GetCommand({
    TableName: ledgerTable,
    Key: { id: 'counter' },
    ProjectionExpression: 'lines',
  })))).toEqual({ name: 'ValidationException' })
  expect(await failure(backend.documentClient.send(new PutCommand({
    TableName: ledgerTable,
    Item: { id: 'unused' },
    ExpressionAttributeValues: { ':unused': 1 },
  })))).toEqual({ name: 'ValidationException' })
  expect(await failure(backend.documentClient.send(new UpdateCommand({
    TableName: ledgerTable,
    Key: { id: 'counter' },
    UpdateExpression: 'SET id = :id',
    ExpressionAttributeValues: { ':id': 'other' },
  })))).toEqual({ name: 'ValidationException' })
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects ADD and DELETE on nested attributes', async () => {
  const key = { pk: 'customer#nested-add', sk: 'a' }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, details: { count: 1, tags: new Set(['x']) } } }))
  for (const expression of ['ADD details.#count :one', 'DELETE details.tags :tags']) {
    const update = backend.documentClient.send(new UpdateCommand({
      TableName: ordersTable,
      Key: key,
      UpdateExpression: expression,
      ...(expression.includes('#count') ? { ExpressionAttributeNames: { '#count': 'count' } } : {}),
      ExpressionAttributeValues: expression.startsWith('ADD') ? { ':one': 1 } : { ':tags': new Set(['x']) },
    }))
    expect((await failure(update)).name).toBe('ValidationException')
  }
})

test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('does not remove a list position that only a SET past the end filled', async () => {
  const key = { pk: 'customer#set-then-remove', sk: 'a' }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, steps: ['a'] } }))
  const updated = await backend.documentClient.send(new UpdateCommand({
    TableName: ordersTable,
    Key: key,
    UpdateExpression: 'SET steps[9] = :x REMOVE steps[1]',
    ExpressionAttributeValues: { ':x': 'x' },
    ReturnValues: 'UPDATED_NEW',
  }))
  expect(updated.Attributes).toEqual({ steps: ['x'] })
  const read = await backend.documentClient.send(new GetCommand({ TableName: ordersTable, Key: key }))
  expect(read.Item?.steps).toEqual(['a', 'x'])
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('cancels a transaction with ValidationError when an update gives an index key the wrong type', async () => {
  const key = { pk: 'customer#index-type', sk: 'a' }
  await backend.documentClient.send(new PutCommand({ TableName: ordersTable, Item: { ...key, status: 'open', amount: 1 } }))
  const transaction = backend.documentClient.send(new TransactWriteCommand({
    TransactItems: [
      { Put: { TableName: ledgerTable, Item: { id: 'index-type' } } },
      {
        Update: {
          TableName: ordersTable,
          Key: key,
          UpdateExpression: 'SET amount = :text',
          ExpressionAttributeValues: { ':text': 'not a number' },
        },
      },
    ],
  }))
  const result = await failure(transaction)
  expect(result.name).toBe('TransactionCanceledException')
  expect(result.codes?.[0]).toBe('None')
  expect(result.codes?.[1]).toBe('ValidationError')
  const ledger = await backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'index-type' } }))
  expect(ledger.Item).toBeUndefined()
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects a batch write request with both a PutRequest and a DeleteRequest', async () => {
  const write = backend.client.send(new BatchWriteItemCommand({
    RequestItems: {
      [ledgerTable]: [{
        PutRequest: { Item: { id: { S: 'both-a' } } },
        DeleteRequest: { Key: { id: { S: 'both-b' } } },
      }],
    },
  }))
  expect((await failure(write)).name).toBe('ValidationException')
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects ALL_PROJECTED_ATTRIBUTES without an index', async () => {
  const query = backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'customer#projected' },
    Select: 'ALL_PROJECTED_ATTRIBUTES',
  }))
  expect((await failure(query)).name).toBe('ValidationException')
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects an empty ConditionExpression instead of writing without a condition', async () => {
  await backend.documentClient.send(new PutCommand({ TableName: ledgerTable, Item: { id: 'empty-condition', note: 'first' } }))
  const put = backend.documentClient.send(new PutCommand({
    TableName: ledgerTable,
    Item: { id: 'empty-condition', note: 'second' },
    ConditionExpression: '',
  }))
  expect((await failure(put)).name).toBe('ValidationException')
  const stored = await backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'empty-condition' } }))
  expect(stored.Item).toEqual({ id: 'empty-condition', note: 'first' })
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects an empty FilterExpression instead of returning every item', async () => {
  const query = backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'customer#empty-filter' },
    FilterExpression: '',
  }))
  expect((await failure(query)).name).toBe('ValidationException')
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects an empty ProjectionExpression instead of returning whole items', async () => {
  const get = backend.documentClient.send(new GetCommand({ TableName: ledgerTable, Key: { id: 'empty-projection' }, ProjectionExpression: '' }))
  expect((await failure(get)).name).toBe('ValidationException')
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects a ProjectionExpression with a Select other than SPECIFIC_ATTRIBUTES', async () => {
  const query = backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'customer#select' },
    ProjectionExpression: 'sk',
    Select: 'COUNT',
  }))
  expect((await failure(query)).name).toBe('ValidationException')
})

// Floci accepts this request; DynamoDB rejects it.
test.skipIf(process.env.MUKUROJI_DYNAMODB_TEST_BACKEND === 'floci')('rejects a key condition with two partition key conditions', async () => {
  const query = backend.documentClient.send(new QueryCommand({
    TableName: ordersTable,
    KeyConditionExpression: 'pk = :a AND pk = :b',
    ExpressionAttributeValues: { ':a': 'customer#a', ':b': 'customer#b' },
  }))
  expect((await failure(query)).name).toBe('ValidationException')
})
