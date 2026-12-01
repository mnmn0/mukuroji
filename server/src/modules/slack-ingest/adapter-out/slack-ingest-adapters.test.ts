import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { expect, test } from 'bun:test'
import { createMutationAuditContext } from '../../audit'
import { parseSlackIngestJob } from '../adapter-in/events/slack-ingest-sqs'
import { DynamoDbSlackIngestStore } from './dynamodb/slack-ingest-store'
import { InMemorySlackIngestStore } from './in-memory/in-memory-slack-ingest-store'
import { parseSlackIngestSecret, SecretsManagerSlackIngestConfigSource } from './secrets-manager/secrets-manager-slack-ingest-config'
import { FetchSlackWebApi } from './slack/slack-web-api'
import { SlackRateLimitedError } from '../errors'

/** Command the fake client received. */
type SentCommand = {
  /** Command class name. */
  name: string
  /** Command input. */
  input: Record<string, unknown>
}

/**
 * Builds a document client that answers reads from a row map and records every command.
 *
 * @param rows - Rows keyed by record key.
 * @param fail - Error thrown by the first transaction, when set.
 * @returns The client and the recorded commands.
 */
function createClient(rows: Record<string, Record<string, unknown>>, fail?: Error) {
  const sent: SentCommand[] = []
  let failure = fail
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      sent.push({ name: command.constructor.name, input: command.input })
      if (command.constructor.name === 'GetCommand') {
        const key = Reflect.get(command.input, 'Key')
        const recordKey = typeof key === 'object' && key !== null ? Reflect.get(key, 'recordKey') : undefined
        return { Item: typeof recordKey === 'string' ? rows[recordKey] : undefined }
      }
      if (command.constructor.name === 'TransactWriteCommand' && failure) {
        const error = failure
        failure = undefined
        throw error
      }
      return {}
    },
  }
  return { client: client as unknown as DynamoDBDocumentClient, sent }
}

/** A stored message row. */
const messageRow = {
  schemaVersion: 1,
  workspaceId: 'w',
  recordKey: 'slack-ingest#message#C012345678#1700000000.000100',
  channelId: 'C012345678',
  ts: '1700000000.000100',
  userId: 'U012345678',
  text: 'MK-1',
  version: '1700000000.000100',
  keys: ['MK-1', 'MK-2'],
  permalink: 'https://example.slack.com/archives/C012345678/p1700000000000100',
  expiresAt: 1800000000,
}

test('a message write is conditional on the version read and replaces its key rows', async () => {
  const { client, sent } = createClient({ [messageRow.recordKey]: messageRow })
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  const outcome = await store.putMessage('w', {
    channelId: 'C012345678', ts: '1700000000.000100', userId: 'U012345678', text: 'MK-2 MK-3',
    version: '1700000100.000000', editedTs: '1700000100.000000', keys: ['MK-2', 'MK-3'],
    permalink: messageRow.permalink, expiresAt: 1800000000,
  }, 2, 3)
  expect(outcome).toBe('written')
  const transaction = sent.find((command) => command.name === 'TransactWriteCommand')
  const items = transaction?.input.TransactItems
  expect(items).toEqual([
    {
      ConditionCheck: expect.objectContaining({
        Key: { workspaceId: 'w', recordKey: 'slack-ingest#channel#C012345678' },
        ConditionExpression: 'mappingRevision = :revision AND attribute_exists(#target)',
        ExpressionAttributeValues: { ':revision': 2 },
      }),
    },
    {
      ConditionCheck: expect.objectContaining({
        Key: { workspaceId: 'w', recordKey: 'slack-ingest#settings' },
        ConditionExpression: '#revision = :settingsRevision',
        ExpressionAttributeValues: { ':settingsRevision': 3 },
      }),
    },
    {
      Put: expect.objectContaining({
        ConditionExpression: '#version = :previousVersion',
        ExpressionAttributeValues: { ':previousVersion': '1700000000.000100' },
      }),
    },
    { Delete: { TableName: 'dev-platform', Key: { workspaceId: 'w', recordKey: 'slack-ingest#key#MK-1#1700000000.000100#C012345678' } } },
    { Put: expect.objectContaining({ Item: expect.objectContaining({ recordKey: 'slack-ingest#key#MK-2#1700000000.000100#C012345678', expiresAt: 1800000000 }) }) },
    { Put: expect.objectContaining({ Item: expect.objectContaining({ recordKey: 'slack-ingest#key#MK-3#1700000000.000100#C012345678' }) }) },
  ])
})

test('an older version or a tombstone is not written', async () => {
  const { client, sent } = createClient({
    [messageRow.recordKey]: { ...messageRow, version: '1700000500.000000' },
    'slack-ingest#message#C012345678#1700000001.000100': {
      schemaVersion: 1, workspaceId: 'w', recordKey: 'slack-ingest#message#C012345678#1700000001.000100', channelId: 'C012345678',
      ts: '1700000001.000100', version: '1700000600.000000', deleted: true, expiresAt: 1700100000,
    },
  })
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  const base = { userId: 'U012345678', text: 'x', keys: [], permalink: 'https://example.slack.com/x', expiresAt: 1800000000, channelId: 'C012345678' }
  expect(await store.putMessage('w', { ...base, ts: '1700000000.000100', version: '1700000100.000000' }, 1, 0)).toBe('stale')
  expect(await store.putMessage('w', { ...base, ts: '1700000001.000100', version: '1700000002.000000' }, 1, 0)).toBe('stale')
  expect(sent.some((command) => command.name === 'TransactWriteCommand')).toBe(false)
})

test('a deleted message becomes a tombstone that a question source fence rejects', async () => {
  const { client, sent } = createClient({ [messageRow.recordKey]: messageRow })
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  await store.deleteMessage('w', { channelId: messageRow.channelId, ts: messageRow.ts }, '1700000900.000000', 1700100000)
  const transaction = sent.find((command) => command.name === 'TransactWriteCommand')
  const items = transaction?.input.TransactItems
  const put: unknown = Array.isArray(items) ? Reflect.get(items[0], 'Put') : undefined
  // A saved answer fences on `attribute_not_exists(deleted)`, so the tombstone must carry it.
  expect(put).toMatchObject({
    Item: { recordKey: messageRow.recordKey, version: '1700000900.000000', deleted: true },
    ConditionExpression: '#version = :previousVersion',
    ExpressionAttributeValues: { ':previousVersion': messageRow.version },
  })
  expect(put).not.toHaveProperty('Item.text')
})

test('a message write fenced out by a mapping change reports unmapped', async () => {
  const fenced = Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
  })
  const { client } = createClient({}, fenced)
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.putMessage('w', {
    channelId: 'C012345678', ts: '1700000000.000100', userId: 'U012345678', text: 'MK-1',
    version: '1700000000.000100', keys: ['MK-1'], permalink: messageRow.permalink, expiresAt: 1800000000,
  }, 1, 0)).toBe('unmapped')
})

test('channel cleanup reads consistently and fences every delete on the mapping revision', async () => {
  const sent: SentCommand[] = []
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      sent.push({ name: command.constructor.name, input: command.input })
      if (command.constructor.name === 'QueryCommand') return { Items: [messageRow] }
      if (command.constructor.name === 'TransactWriteCommand') {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
        })
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.deleteChannelMessages('w', 'C012345678', undefined, 1000, 4)).toEqual({ deleted: 0, done: true, superseded: true })
  expect(sent.find((command) => command.name === 'QueryCommand')?.input.ConsistentRead).toBe(true)
  const items = sent.find((command) => command.name === 'TransactWriteCommand')?.input.TransactItems
  expect(items).toEqual([
    { ConditionCheck: expect.objectContaining({ ConditionExpression: 'mappingRevision = :revision', ExpressionAttributeValues: { ':revision': 4 } }) },
    {
      Delete: {
        TableName: 'dev-platform',
        Key: { workspaceId: 'w', recordKey: messageRow.recordKey },
        ConditionExpression: '#version = :version AND attribute_not_exists(deleted)',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':version': messageRow.version },
      },
    },
    { Delete: { TableName: 'dev-platform', Key: { workspaceId: 'w', recordKey: 'slack-ingest#key#MK-1#1700000000.000100#C012345678' } } },
    { Delete: { TableName: 'dev-platform', Key: { workspaceId: 'w', recordKey: 'slack-ingest#key#MK-2#1700000000.000100#C012345678' } } },
  ])
})

test('channel cleanup keeps tombstones and continues after the last row it read', async () => {
  const tombstone = {
    schemaVersion: 1, workspaceId: 'w', recordKey: 'slack-ingest#message#C012345678#1699999999.000100', channelId: 'C012345678',
    ts: '1699999999.000100', version: '1699999999.000100', deleted: true, expiresAt: 1800000000,
  }
  const sent: SentCommand[] = []
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      sent.push({ name: command.constructor.name, input: command.input })
      if (command.constructor.name === 'QueryCommand') {
        return { Items: [tombstone, messageRow], LastEvaluatedKey: { workspaceId: 'w', recordKey: messageRow.recordKey } }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.deleteChannelMessages('w', 'C012345678', undefined, 2, 4, '1699999000.000100'))
    .toEqual({ deleted: 1, done: false, next: messageRow.ts })
  expect(sent[0]?.input.ExclusiveStartKey).toEqual({ workspaceId: 'w', recordKey: 'slack-ingest#message#C012345678#1699999000.000100' })
  const items = sent.find((command) => command.name === 'TransactWriteCommand')?.input.TransactItems
  expect(JSON.stringify(items)).not.toContain(tombstone.recordKey)
})

test('channel cleanup reads the page again when a message became a tombstone after the query', async () => {
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [messageRow] }
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
      })
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.deleteChannelMessages('w', 'C012345678', undefined, 10, 4, '1699999000.000100'))
    .toEqual({ deleted: 0, done: false, next: '1699999000.000100' })
})

test('a shorter retention lowers the TTL of a kept message and its key rows only', async () => {
  const sent: SentCommand[] = []
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      sent.push({ name: command.constructor.name, input: command.input })
      return command.constructor.name === 'QueryCommand' ? { Items: [messageRow] } : {}
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.shortenChannelExpiry('w', 'C012345678', undefined, 7, 1000)).toEqual({})
  const transaction = sent.find((command) => command.name === 'TransactWriteCommand')?.input.TransactItems
  const updates = (Array.isArray(transaction) ? transaction : []).map((item: unknown) => Reflect.get(item as object, 'Update') as Record<string, unknown>)
  expect(updates.map((input) => Reflect.get(Reflect.get(input, 'Key') as object, 'recordKey'))).toEqual([
    messageRow.recordKey,
    'slack-ingest#key#MK-1#1700000000.000100#C012345678',
    'slack-ingest#key#MK-2#1700000000.000100#C012345678',
  ])
  expect(updates[0]).toMatchObject({
    ConditionExpression: 'attribute_exists(recordKey) AND #version = :version AND attribute_not_exists(deleted) AND expiresAt > :expiresAt',
    ExpressionAttributeValues: expect.objectContaining({ ':expiresAt': 1700000000 + 7 * 86_400 }),
  })
  expect(updates[1]).toMatchObject({ ConditionExpression: 'attribute_exists(recordKey)' })
})

test('a key row removed by TTL first does not stop the message expiry from shortening', async () => {
  const transactions: unknown[][] = []
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [messageRow] }
      const items = Reflect.get(command.input, 'TransactItems')
      transactions.push(Array.isArray(items) ? items : [])
      if (transactions.length === 1) {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
        })
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.shortenChannelExpiry('w', 'C012345678', undefined, 7, 1000)).toEqual({})
  expect(transactions.map((items) => items.length)).toEqual([3, 2])
  expect(JSON.stringify(transactions[1])).not.toContain('MK-1#')
})

test('key index rows past their TTL do not fill the page, and unknown schema rows fail closed', async () => {
  const indexRow = (ts: string, expiresAt: number) => ({
    schemaVersion: 1, workspaceId: 'w', recordKey: `slack-ingest#key#MK-1#${ts}#C012345678`, channelId: 'C012345678', ts, expiresAt,
  })
  let rows: Record<string, unknown>[] = [indexRow('1700000003.000100', 1), indexRow('1700000002.000100', 9_999_999_999)]
  const client = {
    async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') return { Items: rows }
      return { Item: { ...messageRow, recordKey: 'slack-ingest#settings', retentionDays: 30, revision: 1, schemaVersion: 2 } }
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect(await store.listMessageRefsByKey('w', 'MK-1', 1)).toEqual({
    refs: [{ channelId: 'C012345678', ts: '1700000002.000100' }],
    truncated: false,
  })
  rows = [{ ...indexRow('1700000002.000100', 9_999_999_999), schemaVersion: 2 }]
  await expect(store.listMessageRefsByKey('w', 'MK-1', 1)).rejects.toMatchObject({ code: 'SlackIngestRowInvalid' })
  await expect(store.getSettings('w')).rejects.toMatchObject({ code: 'SlackIngestRowInvalid' })
})

test('a membership change is conditional on its event timestamp, and an older one keeps the row', async () => {
  const channelRow = {
    schemaVersion: 1, workspaceId: 'w', recordKey: 'slack-ingest#channel#C012345678', channelId: 'C012345678',
    isPrivate: false, membership: 'joined', mappingRevision: 1, updatedAt: '2026-11-28T00:00:00.000Z',
  }
  const sent: SentCommand[] = []
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      sent.push({ name: command.constructor.name, input: command.input })
      if (command.constructor.name === 'UpdateCommand') {
        throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
      }
      return { Item: channelRow }
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  const channel = await store.recordMembership('w', {
    channelId: 'C012345678', isPrivate: false, membership: 'left', eventTs: '1700000100.000100', now: '2026-11-28T00:00:01.000Z',
  })
  expect(channel.membership).toBe('joined')
  expect(sent[0]?.input).toMatchObject({
    ConditionExpression: 'attribute_not_exists(membershipEventTs) OR membershipEventTs <= :eventTs',
    ExpressionAttributeValues: expect.objectContaining({ ':eventTs': '1700000100.000100', ':membership': 'left' }),
  })
})

test('a malformed stored row fails closed', async () => {
  const { client } = createClient({ 'slack-ingest#channel#C012345678': { recordKey: 'slack-ingest#channel#C012345678', channelId: 'C012345678' } })
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  await expect(store.getChannel('w', 'C012345678')).rejects.toMatchObject({ code: 'SlackIngestRowInvalid' })
})

test('a mapping change is conditional on the mapping revision and is audited', async () => {
  const conditionFailure = Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
  })
  const channelRow = {
    schemaVersion: 1, workspaceId: 'w', recordKey: 'slack-ingest#channel#C012345678', channelId: 'C012345678',
    isPrivate: false, membership: 'joined', mappingRevision: 4, updatedAt: '2026-11-28T00:00:00.000Z',
  }
  const { client, sent } = createClient({ [channelRow.recordKey]: channelRow }, conditionFailure)
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  await expect(store.setChannelTarget('w', 'C012345678', { kind: 'team', teamId: 'team-a' }, 3, {
    context: undefined as never,
    now: '2026-11-28T00:00:00.000Z',
  })).rejects.toMatchObject({ code: 'SlackChannelMappingConflict' })
  // A channel never recorded is not found, not a conflict.
  const missing = createClient({}, conditionFailure)
  await expect(new DynamoDbSlackIngestStore('dev-platform', missing.client).setChannelTarget('w', 'C012345678', undefined, 0, {
    context: undefined as never,
    now: '2026-11-28T00:00:00.000Z',
  })).rejects.toMatchObject({ code: 'SlackChannelNotFound' })
  const update = sent.find((command) => command.name === 'TransactWriteCommand')?.input.TransactItems
  expect(update).toEqual([{
    Update: expect.objectContaining({
      ConditionExpression: 'attribute_exists(recordKey) AND mappingRevision = :expected',
      ExpressionAttributeValues: expect.objectContaining({ ':expected': 3, ':next': 4, ':target': { kind: 'team', teamId: 'team-a' } }),
    }),
  }])
})

test('a mapping change writes the channel and its audit event in one transaction', async () => {
  const channelRow = {
    schemaVersion: 1, workspaceId: 'w', recordKey: 'slack-ingest#channel#C012345678', channelId: 'C012345678',
    isPrivate: false, membership: 'joined', mappingRevision: 1, updatedAt: '2026-11-28T00:00:00.000Z',
  }
  const { client, sent } = createClient({ [channelRow.recordKey]: channelRow })
  const store = new DynamoDbSlackIngestStore('dev-platform', client, 'audit-table')
  const context = createMutationAuditContext({
    workspaceId: 'w',
    actor: { id: 'u', kind: 'user', displayName: 'U' },
    idempotencyKey: 'key',
    request: { method: 'PUT', path: '/x', body: {} },
    source: { kind: 'api' },
  })
  await store.setChannelTarget('w', 'C012345678', { kind: 'team', teamId: 'team-a' }, 1, { context, now: '2026-11-28T00:00:00.000Z' })
  const items = sent.find((command) => command.name === 'TransactWriteCommand')?.input.TransactItems
  expect(items).toEqual([
    { Update: expect.objectContaining({ TableName: 'dev-platform', Key: { workspaceId: 'w', recordKey: channelRow.recordKey } }) },
    { Put: expect.objectContaining({ TableName: 'audit-table' }) },
  ])
})

test('queued jobs are rebuilt from allowlisted fields only', () => {
  expect(parseSlackIngestJob(JSON.stringify({
    kind: 'event', workspaceId: 'w', eventId: 'Ev1',
    event: {
      kind: 'message-posted', channelKind: 'public',
      message: { channelId: 'C012345678', ts: '1700000000.000100', userId: 'U012345678', text: 'hi', version: '1700000000.000100', extra: 'dropped' },
    },
  }))).toEqual({
    kind: 'event', workspaceId: 'w', eventId: 'Ev1',
    event: { kind: 'message-posted', channelKind: 'public', message: { channelId: 'C012345678', ts: '1700000000.000100', userId: 'U012345678', text: 'hi', version: '1700000000.000100' } },
  })
  expect(parseSlackIngestJob(JSON.stringify({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, examined: 40 })))
    .toEqual({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, examined: 40 })
  expect(parseSlackIngestJob(JSON.stringify({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, step: 3 })))
    .toEqual({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, step: 3 })
  expect(() => parseSlackIngestJob(JSON.stringify({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, step: 1.5 })))
    .toThrow('step is invalid.')
  expect(() => parseSlackIngestJob(JSON.stringify({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, examined: -1 })))
    .toThrow()
  expect(parseSlackIngestJob(JSON.stringify({ kind: 'prune', workspaceId: 'w', channelId: 'C012345678', mode: 'all', mappingRevision: 2 })))
    .toEqual({ kind: 'prune', workspaceId: 'w', channelId: 'C012345678', mode: 'all', mappingRevision: 2 })
  expect(() => parseSlackIngestJob(JSON.stringify({ kind: 'prune', workspaceId: 'w', channelId: 'bad', mode: 'all', mappingRevision: 2 }))).toThrow(TypeError)
  expect(() => parseSlackIngestJob('not json')).toThrow()
  const thread = { parentTs: '1700000000.000100', cursor: 'p2', count: 3, examined: 9 }
  expect(parseSlackIngestJob(JSON.stringify({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, examined: 9, thread })))
    .toEqual({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, examined: 9, thread })
  // A thread checkpoint whose total the job does not carry would restart the load count.
  expect(() => parseSlackIngestJob(JSON.stringify({ kind: 'backfill', workspaceId: 'w', channelId: 'C012345678', mappingRevision: 2, thread })))
    .toThrow(TypeError)
  const edited = (editedTs: unknown) => JSON.stringify({
    kind: 'event', workspaceId: 'w', eventId: 'Ev1',
    event: {
      kind: 'message-changed', channelKind: 'public',
      message: { channelId: 'C012345678', ts: '1700000000.000100', userId: 'U012345678', text: 'hi', editedTs },
    },
  })
  expect(() => parseSlackIngestJob(edited(1700000000))).toThrow(TypeError)
  expect(parseSlackIngestJob(edited('1700000100.000100'))).toMatchObject({ event: { message: { version: '1700000100.000100' } } })
})

test('the secret must hold every field in its expected shape', () => {
  const valid = { signingSecret: '0123456789abcdef0123456789abcdef', botToken: 'xoxb-123-456-abcdef', teamId: 'T012345678', workspaceId: 'ws-1' }
  expect(parseSlackIngestSecret(JSON.stringify(valid))).toEqual(valid)
  expect(parseSlackIngestSecret(JSON.stringify({ ...valid, appId: 'A012345678' }))).toMatchObject({ appId: 'A012345678' })
  // Existing canonical Workspace IDs such as `user#<email>` are accepted.
  expect(parseSlackIngestSecret(JSON.stringify({ ...valid, workspaceId: 'user#owner@example.com' }))).toMatchObject({ workspaceId: 'user#owner@example.com' })
  for (const broken of [{ ...valid, botToken: 'xoxp-user' }, { ...valid, teamId: 'x' }, { ...valid, workspaceId: '' }, { ...valid, workspaceId: 'has space' }]) {
    expect(() => parseSlackIngestSecret(JSON.stringify(broken))).toThrow()
  }
  expect(() => parseSlackIngestSecret('{')).toThrow()
})

test('a missing secret means not configured, and reads are cached', async () => {
  let calls = 0
  const missing = Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' })
  const client = { async send() { calls += 1; throw missing } } as unknown as SecretsManagerClient
  const source = new SecretsManagerSlackIngestConfigSource(client, 'mukuroji/slack-ingest', () => 1_000)
  expect(await source.read()).toBeUndefined()
  expect(await source.read()).toBeUndefined()
  expect(calls).toBe(1)
})

test('a Secrets Manager failure becomes a fixed unavailable error, and parallel reads share one call', async () => {
  const denied = Object.assign(new Error('arn:aws:secretsmanager:secret detail'), { name: 'AccessDeniedException' })
  const failing = { async send() { throw denied } } as unknown as SecretsManagerClient
  const error = await new SecretsManagerSlackIngestConfigSource(failing, 'mukuroji/slack-ingest', () => 1_000).read()
    .catch((caught: unknown) => caught)
  expect(error).toMatchObject({ code: 'SlackIngestSecretUnavailable' })
  expect(String(Reflect.get(Object(error), 'message'))).not.toContain('arn:')
  let calls = 0
  const secret = { signingSecret: '0123456789abcdef0123456789abcdef', botToken: 'xoxb-123-456-abcdef', teamId: 'T012345678', workspaceId: 'ws-1' }
  const client = { async send() { calls += 1; return { SecretString: JSON.stringify(secret) } } } as unknown as SecretsManagerClient
  const source = new SecretsManagerSlackIngestConfigSource(client, 'mukuroji/slack-ingest', () => 1_000)
  const [first, second] = await Promise.all([source.read(), source.read()])
  expect(first).toEqual(secret)
  expect(second).toEqual(secret)
  expect(calls).toBe(1)
})

test('the Web API client posts to slack.com with the bot token and maps 429', async () => {
  const requests: { url: string, init: RequestInit }[] = []
  const responses = [
    new Response(JSON.stringify({ ok: true, messages: [{ ts: '1' }], has_more: true, response_metadata: { next_cursor: 'abc' } })),
    new Response('', { status: 429, headers: { 'Retry-After': '7' } }),
    new Response(JSON.stringify({ ok: false, error: 'not_in_channel' })),
  ]
  const api = new FetchSlackWebApi('xoxb-1-2-token', async (url, init) => {
    requests.push({ url, init })
    const response = responses.shift()
    if (!response) throw new Error('no response')
    return response
  })
  expect(await api.history('C012345678', '1700000000.000000')).toEqual({ messages: [{ ts: '1' }], nextCursor: 'abc' })
  expect(requests[0]?.url).toBe('https://slack.com/api/conversations.history')
  expect(new Headers(requests[0]?.init.headers).get('Authorization')).toBe('Bearer xoxb-1-2-token')
  expect(String(requests[0]?.init.body)).toContain('channel=C012345678')
  const limited = await api.authTest().catch((error: unknown) => error)
  expect(limited).toBeInstanceOf(SlackRateLimitedError)
  expect(limited).toMatchObject({ retryAfterSeconds: 7 })
  await expect(api.conversationInfo('C012345678')).rejects.toMatchObject({ code: 'SlackApiError' })
})

test('the Web API client follows a cursor without has_more, rejects a page without messages, and hides unknown errors', async () => {
  const responses = [
    new Response(JSON.stringify({ ok: true, messages: [], response_metadata: { next_cursor: 'next' } })),
    new Response(JSON.stringify({ ok: true, messages: {} })),
    new Response(JSON.stringify({ ok: false, error: 'secret <token> text' })),
    new Response('x'.repeat(5 * 1024 * 1024 + 1)),
  ]
  const api = new FetchSlackWebApi('xoxb-1-2-token', async () => {
    const response = responses.shift()
    if (!response) throw new Error('no response')
    return response
  })
  expect(await api.replies('C012345678', '1700000000.000100', '1700000000.000000')).toEqual({ messages: [], nextCursor: 'next' })
  await expect(api.history('C012345678', '1700000000.000000')).rejects.toMatchObject({ code: 'SlackApiResponseInvalid' })
  const unknown = await api.authTest().catch((error: unknown) => error)
  expect(unknown).toMatchObject({ code: 'SlackApiError' })
  expect(String(Reflect.get(Object(unknown), 'message'))).not.toContain('secret')
  await expect(api.authTest()).rejects.toMatchObject({ code: 'SlackApiResponseTooLarge' })
})

test('the Web API client reads the team ID from auth.test and tells a missing thread apart', async () => {
  const responses = [
    new Response(JSON.stringify({ ok: true, url: 'https://example.slack.com/', user_id: 'U012345678', team_id: 'T012345678' })),
    new Response(JSON.stringify({ ok: true, url: 'https://example.slack.com/', user_id: 'U012345678' })),
    new Response(JSON.stringify({ ok: false, error: 'thread_not_found' })),
  ]
  const api = new FetchSlackWebApi('xoxb-1-2-token', async () => {
    const response = responses.shift()
    if (!response) throw new Error('no response')
    return response
  })
  expect(await api.authTest()).toEqual({ url: 'https://example.slack.com/', userId: 'U012345678', teamId: 'T012345678' })
  await expect(api.authTest()).rejects.toMatchObject({ code: 'SlackApiResponseInvalid' })
  await expect(api.replies('C012345678', '1700000000.000100', '1700000000.000000')).rejects.toMatchObject({ code: 'SlackThreadNotFound' })
})

test('the Web API client reads user identities, permalinks, and opens modals for the decision shortcut', async () => {
  const requests: Array<{ url: string, body: string }> = []
  const responses = [
    new Response(JSON.stringify({
      ok: true,
      user: { id: 'U012345678', team_id: 'T012345678', is_email_confirmed: true, profile: { email: 'hanako@example.com' } },
    })),
    new Response(JSON.stringify({ ok: true, user: { id: 'USLACKBOT', team_id: 'T012345678', profile: {} } })),
    new Response(JSON.stringify({ ok: true, user: { id: 'U012345678', profile: {} } })),
    new Response(JSON.stringify({ ok: true, permalink: 'https://example.slack.com/archives/C012345678/p1700000000000100' })),
    new Response(JSON.stringify({ ok: true, permalink: 'javascript:alert(1)' })),
    new Response(JSON.stringify({ ok: false, error: 'message_not_found' })),
    new Response(JSON.stringify({ ok: true, view: { id: 'V0123456789' } })),
  ]
  const api = new FetchSlackWebApi('xoxb-1-2-token', async (url, init) => {
    requests.push({ url, body: typeof init.body === 'string' ? init.body : '' })
    const response = responses.shift()
    if (!response) throw new Error('no response')
    return response
  })
  expect(await api.userIdentity('U012345678')).toEqual({
    teamId: 'T012345678', deleted: false, bot: false, emailConfirmed: true, email: 'hanako@example.com',
  })
  expect(await api.userIdentity('USLACKBOT')).toEqual({ teamId: 'T012345678', deleted: false, bot: true, emailConfirmed: false })
  await expect(api.userIdentity('U012345678')).rejects.toMatchObject({ code: 'SlackApiResponseInvalid' })
  expect(await api.permalink('C012345678', '1700000000.000100')).toBe('https://example.slack.com/archives/C012345678/p1700000000000100')
  await expect(api.permalink('C012345678', '1700000000.000100')).rejects.toMatchObject({ code: 'SlackApiResponseInvalid' })
  await expect(api.permalink('C012345678', '1700000000.000100')).rejects.toMatchObject({ code: 'SlackMessageNotFound' })
  await api.openView('12345.98765.abcd', { type: 'modal', title: { type: 'plain_text', text: 't' }, close: { type: 'plain_text', text: 'c' }, blocks: [] })
  const opened = new URLSearchParams(requests.at(-1)?.body)
  expect(requests.at(-1)?.url).toBe('https://slack.com/api/views.open')
  expect(opened.get('trigger_id')).toBe('12345.98765.abcd')
  expect(JSON.parse(opened.get('view') ?? '{}')).toMatchObject({ type: 'modal' })
})

test('the channel mapping fence holds only while the channel keeps its mapping revision and the bot', () => {
  const { client } = createClient({})
  const store = new DynamoDbSlackIngestStore('dev-table', client)
  expect(store.channelMappingFence('w', 'C012345678', 3)).toEqual({
    ConditionCheck: {
      TableName: 'dev-table',
      Key: { workspaceId: 'w', recordKey: 'slack-ingest#channel#C012345678' },
      ConditionExpression: 'mappingRevision = :revision AND membership = :joined AND attribute_exists(#target)',
      ExpressionAttributeNames: { '#target': 'target' },
      ExpressionAttributeValues: { ':revision': 3, ':joined': 'joined' },
    },
  })
})

test('a load advance is conditional on its step, and a stored advance is read back', async () => {
  const channelRow = {
    schemaVersion: 1, workspaceId: 'w', recordKey: 'slack-ingest#channel#C012345678', channelId: 'C012345678',
    isPrivate: false, membership: 'joined', target: { kind: 'team', teamId: 'team-a' }, mappingRevision: 1,
    backfill: { status: 'running', importedCount: 3 },
    backfillProgress: { step: 2, continuation: { cursor: 'p3', examined: 40 } },
    updatedAt: '2026-11-29T00:00:00.000Z',
  }
  const { client, sent } = createClient({ [channelRow.recordKey]: channelRow })
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  expect((await store.getChannel('w', 'C012345678'))?.backfillProgress).toEqual({ step: 2, continuation: { cursor: 'p3', examined: 40 } })

  await store.updateBackfill('w', 'C012345678', 1, { status: 'running', importedCount: 4 }, 'now', {
    expected: { step: 2 }, next: { step: 3, continuation: { cursor: 'p4', examined: 80 } },
  })
  await store.updateBackfill('w', 'C012345678', 1, { status: 'running', importedCount: 4 }, 'now', { expected: { step: 0 }, next: { step: 1 } })
  await store.updateBackfill('w', 'C012345678', 1, { status: 'running', importedCount: 4 }, 'now', {
    expected: { step: 0, load: 'Ev012345' }, next: { step: 1, load: 'Ev012345' },
  })
  await store.updateBackfill('w', 'C012345678', 1, { status: 'pending', importedCount: 0 }, 'now', { next: { step: 0 } })
  const updates = sent.filter((command) => command.name === 'UpdateCommand').map((command) => command.input)
  expect(updates[0]).toMatchObject({
    UpdateExpression: 'SET backfill = :backfill, backfillProgress = :progress, updatedAt = :now',
    ConditionExpression: 'attribute_exists(#target) AND mappingRevision = :revision AND '
      + '(backfillProgress.#step = :expectedStep AND attribute_not_exists(backfillProgress.#load))',
    ExpressionAttributeValues: { ':expectedStep': 2, ':progress': { step: 3, continuation: { cursor: 'p4', examined: 80 } } },
  })
  // A load that has not advanced has no progress attribute yet.
  expect(updates[1]?.ConditionExpression).toContain('(attribute_not_exists(backfillProgress) OR (backfillProgress.#step = :expectedStep')
  // A load a join started is matched by its ID too.
  expect(updates[2]).toMatchObject({
    ConditionExpression: expect.stringContaining('backfillProgress.#load = :expectedLoad'),
    ExpressionAttributeValues: { ':expectedLoad': 'Ev012345' },
  })
  // Starting a load writes step 0 without a step condition.
  expect(updates[3]?.ConditionExpression).toBe('attribute_exists(#target) AND mappingRevision = :revision')
  await store.updateBackfill('w', 'C012345678', 1, { status: 'pending', importedCount: 0 }, 'now', {
    next: { step: 0, load: 'Ev012346' }, joinEventTs: '1700000000.000300', newLoad: true,
  })
  // A load a join starts is written only while that join is the last membership change.
  expect(sent.filter((command) => command.name === 'UpdateCommand').at(-1)?.input).toMatchObject({
    ConditionExpression: 'attribute_exists(#target) AND mappingRevision = :revision AND membershipEventTs = :joinEventTs'
      + ' AND (attribute_not_exists(backfillProgress.#load) OR backfillProgress.#load <> :newLoad)',
    ExpressionAttributeValues: { ':joinEventTs': '1700000000.000300', ':newLoad': 'Ev012346' },
  })

  const corrupt = createClient({ [channelRow.recordKey]: { ...channelRow, backfillProgress: { step: -1 } } })
  await expect(new DynamoDbSlackIngestStore('dev-platform', corrupt.client).getChannel('w', 'C012345678')).rejects.toThrow()
})

test('recent channel messages are read newest first from the retention bound, skipping tombstones and expired rows', async () => {
  /** Builds a stored message row at the timestamp, with optional overrides. */
  const row = (ts: string, extra: Record<string, unknown> = {}) => ({
    ...messageRow,
    recordKey: `slack-ingest#message#C012345678#${ts}`,
    ts,
    version: ts,
    expiresAt: Math.floor(Date.now() / 1000) + 86_400,
    ...extra,
  })
  const pages = [
    { Items: [row('1700000003.000100'), row('1700000002.000100', { deleted: true })], LastEvaluatedKey: { recordKey: 'next' } },
    { Items: [row('1700000001.000100', { expiresAt: 1 }), row('1700000000.000100')] },
  ]
  const sent: SentCommand[] = []
  const client = {
    async send(command: { constructor: { name: string }, input: Record<string, unknown> }) {
      sent.push({ name: command.constructor.name, input: command.input })
      return pages.shift() ?? { Items: [] }
    },
  } as unknown as DynamoDBDocumentClient
  const store = new DynamoDbSlackIngestStore('dev-platform', client)
  const messages = await store.listRecentChannelMessages('w', 'C012345678', '1699990000.000000', 5)
  expect(messages.map((message) => message.ts)).toEqual(['1700000003.000100', '1700000000.000100'])
  expect(sent[0]?.input).toMatchObject({
    KeyConditionExpression: 'workspaceId = :workspaceId AND recordKey BETWEEN :from AND :to',
    ExpressionAttributeValues: {
      ':workspaceId': 'w',
      ':from': 'slack-ingest#message#C012345678#1699990000.000000',
      ':to': 'slack-ingest#message#C012345678#~',
    },
    ScanIndexForward: false,
    ConsistentRead: true,
    Limit: 5,
  })
  expect(sent[1]?.input).toMatchObject({ ExclusiveStartKey: { recordKey: 'next' } })
})

test('the in-memory store also skips expired rows when listing recent channel messages', async () => {
  const store = new InMemorySlackIngestStore()
  const now = new Date().toISOString()
  await store.recordMembership('w', { channelId: 'C012345678', name: 'release', isPrivate: false, membership: 'joined', now })
  await store.setChannelTarget('w', 'C012345678', { kind: 'team', teamId: 'core-team' }, 0, { context: { actor: 'admin' }, now })
  const live = Math.floor(Date.now() / 1000) + 86_400
  /** Stores a message at the timestamp that expires at the given TTL. */
  const put = (ts: string, expiresAt: number) => store.putMessage('w', {
    channelId: 'C012345678', ts, userId: 'U012345678', text: ts, version: ts, keys: [], expiresAt,
    permalink: `https://example.slack.com/archives/C012345678/p${ts.replace('.', '')}`,
  }, 1, 0)
  await put('1700000002.000100', live)
  await put('1700000001.000100', 1)
  await put('1700000000.000100', live)
  const messages = await store.listRecentChannelMessages('w', 'C012345678', '1699990000.000000', 5)
  expect(messages.map((message) => message.ts)).toEqual(['1700000002.000100', '1700000000.000100'])
})
