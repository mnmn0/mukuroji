import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { ProjectRetrospective } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import { createMutationAuditContext } from '../../../audit'
import { DynamoDbProjectRetrospectiveStore } from './project-retrospective-store'

/** Scope shared by every test. */
const scope = { workspaceId: 'w', teamId: 't', projectId: 'p' }

/** Retrospective written by the tests. */
const retrospective: ProjectRetrospective = {
  teamId: 't',
  projectId: 'p',
  status: 'confirmed',
  summary: 'Closed on time.',
  lessons: [{ kind: 'keep', text: 'Weekly releases', evidence: [{ kind: 'decision', id: 'd1', label: 'Ship weekly' }] }],
  unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'moved', destinationProjectId: 'p2', title: 'Docs' }],
  confirmedAt: '2026-12-03T00:00:00.000Z',
  confirmedBy: { userId: 'u@example.com', displayName: 'U' },
  revision: 1,
  updatedAt: '2026-12-03T00:00:00.000Z',
}

/** Stored row of {@link retrospective}. */
const row = {
  workspaceId: 'w',
  recordKey: 'PROJECT_RETROSPECTIVE#t#p',
  entryType: 'project-retrospective',
  schemaVersion: 1,
  ...retrospective,
  saveReceipts: [{ saveKey: 'k1', receipt: 'r1' }],
}

/** Receipt fields of a save that has not been applied before. */
const receipts = { saveReceipts: [{ saveKey: 'k2', receipt: 'r2' }], saveKey: 'k2', saveReceipt: 'r2' }

/** Caller fence included in every write. */
const callerAuthorization = [{ ConditionCheck: { TableName: 'access', Key: { k: 'v' }, ConditionExpression: 'attribute_exists(k)' } }]

/** Audit context of the writes. */
const auditContext = createMutationAuditContext({
  workspaceId: 'w',
  actor: { id: 'u', kind: 'user', displayName: 'U' },
  idempotencyKey: 'key',
  request: { method: 'PUT', path: '/x', body: {} },
  source: { kind: 'api' },
})

/** Command the fake client received. */
type SentCommand = {
  /** Command class name. */
  name: string
  /** Command input. */
  input: Record<string, unknown>
}

/**
 * Builds a document client that records commands and answers with fixed results.
 *
 * @param answer - Result for each command, by command class name.
 * @returns The client and the commands it received.
 */
function createClient(answer: (command: SentCommand) => unknown): { client: DynamoDBDocumentClient; sent: SentCommand[] } {
  const sent: SentCommand[] = []
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const recorded = { name: command.constructor.name, input: command.input }
      sent.push(recorded)
      return answer(recorded)
    },
  }
  // The store only calls `send`, so the fake needs no other client member.
  return { client: Object.assign(Object.create(null), client), sent }
}

test('reads one row and every row of a Team, and fails on a broken row', async () => {
  const { client } = createClient((command) => command.name === 'GetCommand' ? { Item: row } : { Items: [row] })
  const store = new DynamoDbProjectRetrospectiveStore('planning', client)
  expect(await store.get(scope)).toEqual(retrospective)
  expect(await store.getRecord(scope)).toEqual({ retrospective, saveReceipts: [{ saveKey: 'k1', receipt: 'r1' }] })
  expect(await store.listTeam('w', 't')).toEqual([retrospective])
  const withoutReceipts = createClient(() => ({ Item: { ...row, saveReceipts: undefined } }))
  await expect(new DynamoDbProjectRetrospectiveStore('planning', withoutReceipts.client).getRecord(scope)).rejects.toMatchObject({ status: 502 })

  const broken = createClient(() => ({ Items: [{ ...row, status: 'unknown' }] }))
  await expect(new DynamoDbProjectRetrospectiveStore('planning', broken.client).listTeam('w', 't')).rejects.toMatchObject({ status: 502 })
})

test('writes the row, the caller fences, and the audit event in one transaction guarded by the revision', async () => {
  const { client, sent } = createClient(() => ({}))
  const store = new DynamoDbProjectRetrospectiveStore('planning', client, 'audit')
  await store.save({ ...scope, previous: retrospective, next: { ...retrospective, revision: 2 }, ...receipts, callerAuthorization, auditContext })
  const items = (sent[0]?.input.TransactItems ?? []) as Record<string, Record<string, unknown>>[]
  expect(items).toHaveLength(3)
  expect(items[0]?.Put).toMatchObject({
    Item: { recordKey: 'PROJECT_RETROSPECTIVE#t#p', revision: 2, saveReceipts: receipts.saveReceipts },
    ExpressionAttributeValues: { ':revision': 1 },
  })

})

test('tells a failed condition from a transient cancellation', async () => {
  /**
   * Saves through a client whose transaction is cancelled with the given reason codes.
   *
   * @param codes - Cancellation reason per transaction item.
   * @returns The rejected save.
   */
  const saveCancelled = (codes: string[]) => {
    const canceled = createClient((command) => {
      // No row was stored by an earlier attempt of this save.
      if (command.name === 'GetCommand') return {}
      throw Object.assign(new Error('canceled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: codes.map((Code) => ({ Code })),
      })
    })
    return new DynamoDbProjectRetrospectiveStore('planning', canceled.client).save({
      ...scope,
      previous: null,
      next: retrospective,
      ...receipts,
      callerAuthorization,
      auditContext,
    })
  }
  const others = callerAuthorization.map(() => 'None')
  await expect(saveCancelled(['ConditionalCheckFailed', ...others])).rejects.toMatchObject({ status: 409 })
  await expect(saveCancelled(['TransactionConflict', ...others])).rejects.toMatchObject({ status: 503 })
  await expect(saveCancelled(['ValidationError', ...others])).rejects.toMatchObject({ status: 502 })
})

test('returns the stored retrospective when a concurrent attempt of the same save took the revision first', async () => {
  /**
   * Saves through a client whose transaction fails on the row condition and whose read returns the given row.
   *
   * @param stored - Row the read returns.
   * @returns The save.
   */
  const saveAfterRace = (stored: Record<string, unknown>) => {
    const { client } = createClient((command) => {
      if (command.name === 'GetCommand') return { Item: stored }
      throw Object.assign(new Error('canceled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: ['ConditionalCheckFailed', ...callerAuthorization.map(() => 'None')].map((Code) => ({ Code })),
      })
    })
    return new DynamoDbProjectRetrospectiveStore('planning', client).save({
      ...scope,
      previous: null,
      next: retrospective,
      ...receipts,
      callerAuthorization,
      auditContext,
    })
  }
  expect(await saveAfterRace({ ...row, saveReceipts: receipts.saveReceipts })).toEqual(retrospective)
  await expect(saveAfterRace(row)).rejects.toMatchObject({ status: 409 })
})

test('returns the stored retrospective when the same save also wrote its audit event first', async () => {
  /**
   * Saves with an audit table through a client whose transaction is cancelled with the given codes.
   *
   * @param codes - Cancellation reason per transaction item.
   * @returns The save.
   */
  const saveAfterRace = (codes: string[]) => {
    const { client } = createClient((command) => {
      if (command.name === 'GetCommand') return { Item: { ...row, saveReceipts: receipts.saveReceipts } }
      throw Object.assign(new Error('canceled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: codes.map((Code) => ({ Code })),
      })
    })
    return new DynamoDbProjectRetrospectiveStore('planning', client, 'audit').save({
      ...scope,
      previous: null,
      next: retrospective,
      ...receipts,
      callerAuthorization,
      auditContext,
    })
  }
  const fences = callerAuthorization.map(() => 'None')
  expect(await saveAfterRace(['ConditionalCheckFailed', ...fences, 'ConditionalCheckFailed'])).toEqual(retrospective)
  expect(await saveAfterRace(['ConditionalCheckFailed', ...fences, 'None'])).toEqual(retrospective)
  await expect(saveAfterRace(['ConditionalCheckFailed', ...callerAuthorization.map(() => 'ConditionalCheckFailed'), 'None']))
    .rejects.toMatchObject({ status: 409 })
})

test('classifies a failed read as retryable or as a storage failure', async () => {
  /**
   * Builds a store whose every read throws an error with the given name.
   *
   * @param name - Error name.
   * @returns The store.
   */
  const failingStore = (name: string) => new DynamoDbProjectRetrospectiveStore('planning', createClient(() => {
    throw Object.assign(new Error('failed'), { name })
  }).client)
  await expect(failingStore('ThrottlingException').get(scope)).rejects.toMatchObject({ status: 503, code: 'ProjectRetrospectiveRetryable' })
  await expect(failingStore('ProvisionedThroughputExceededException').listTeam('w', 't')).rejects.toMatchObject({ status: 503 })
  await expect(failingStore('AccessDeniedException').getRecord(scope)).rejects.toMatchObject({ status: 502, code: 'ProjectRetrospectiveStorageFailure' })
})

test('reports a failed read after a cancelled save instead of a conflict', async () => {
  const { client } = createClient((command) => {
    if (command.name === 'GetCommand') throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' })
    throw Object.assign(new Error('canceled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: ['ConditionalCheckFailed', ...callerAuthorization.map(() => 'None')].map((Code) => ({ Code })),
    })
  })
  await expect(new DynamoDbProjectRetrospectiveStore('planning', client).save({
    ...scope,
    previous: null,
    next: retrospective,
    ...receipts,
    callerAuthorization,
    auditContext,
  })).rejects.toMatchObject({ status: 503, code: 'ProjectRetrospectiveRetryable' })
})
