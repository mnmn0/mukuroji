import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { expect, test } from 'bun:test'
import { PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX } from '../../application/project-decision-candidates'
import {
  addProjectDecisionCandidateDismissal,
  DynamoDbProjectDecisionCandidateDismissalStore,
} from './project-decision-candidate-dismissal-store'

/** Scope shared by the store tests. */
const scope = { workspaceId: 'w', teamId: 't', projectId: 'p' }

/** Caller fence included in every dismissal. */
const fence = { ConditionCheck: { TableName: 'access', Key: { k: 'v' }, ConditionExpression: 'attribute_exists(k)' } }

/**
 * Creates a fake document client that answers reads with a row and fails writes as told.
 *
 * @param row - Stored dismissal row, if any.
 * @param writeCodes - Cancellation codes of each write in turn; an empty list lets it succeed.
 * @returns The client and the commands it received.
 */
function createClient(row: Record<string, unknown> | undefined, writeCodes: string[][] = []): {
  client: DynamoDBDocumentClient
  sent: { name: string, input: Record<string, unknown> }[]
} {
  const sent: { name: string, input: Record<string, unknown> }[] = []
  const client = {
    send: async (command: { constructor: { name: string }, input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input })
      if (command.constructor.name === 'GetCommand') return { Item: row }
      const codes = writeCodes.shift() ?? []
      if (codes.length === 0) return {}
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: codes.map((Code) => ({ Code })),
      })
    },
  }
  return { client: Object.assign(Object.create(null), client), sent }
}

/**
 * Builds a stored dismissal row of the test scope.
 *
 * @param overrides - Attributes that differ from a valid row.
 * @returns The row.
 */
function storedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entryType: 'project-decision-candidate-dismissals',
    schemaVersion: 1,
    teamId: 't',
    projectId: 'p',
    revision: 2,
    updatedAt: '2026-11-20T00:00:00.000Z',
    dismissals: {},
    ...overrides,
  }
}

/** Dismissal written by the store tests. */
const dismissal = {
  candidateId: 'abc',
  now: '2026-12-03T00:00:00.000Z',
  keepAfter: '2026-11-03T00:00:00.000Z',
  callerAuthorization: [fence],
}

test('writes a dismissal with the caller fence in one transaction', async () => {
  const { client, sent } = createClient(undefined)
  await new DynamoDbProjectDecisionCandidateDismissalStore('planning', client).dismissCandidate(scope, dismissal)
  const write = sent.find((command) => command.name === 'TransactWriteCommand')
  expect(write?.input.TransactItems).toEqual([expect.objectContaining({ Put: expect.anything() }), fence])
})

test('refuses a dismissal when the caller lost access, and without fences', async () => {
  const { client } = createClient(undefined, [['None', 'ConditionalCheckFailed']])
  const store = new DynamoDbProjectDecisionCandidateDismissalStore('planning', client)
  await expect(store.dismissCandidate(scope, dismissal)).rejects.toMatchObject({ status: 409 })
  await expect(store.dismissCandidate(scope, { ...dismissal, callerAuthorization: [] })).rejects.toMatchObject({ status: 503 })
})

test('tries again only when another dismissal took the revision', async () => {
  const { client, sent } = createClient(storedRow(), [['ConditionalCheckFailed', 'None']])
  await new DynamoDbProjectDecisionCandidateDismissalStore('planning', client).dismissCandidate(scope, dismissal)
  expect(sent.filter((command) => command.name === 'TransactWriteCommand')).toHaveLength(2)
})

test.each([
  ['another schema version', { schemaVersion: 2 }],
  ['another Team', { teamId: 'other' }],
  ['another Project', { projectId: 'other' }],
  ['a revision below 1', { revision: 0 }],
  ['a fractional revision', { revision: 1.5 }],
  ['a malformed update time', { updatedAt: 'yesterday' }],
  ['a malformed dismissal time', { dismissals: { abc: '2026-11-20' } }],
  ['an update time on a day that does not exist', { updatedAt: '2026-02-30T00:00:00.000Z' }],
  ['a dismissal time on a day that does not exist', { dismissals: { abc: '2026-04-31T00:00:00.000Z' } }],
])('fails closed on a dismissal row with %s instead of rewriting it', async (_label, overrides) => {
  const { client, sent } = createClient(storedRow(overrides))
  const store = new DynamoDbProjectDecisionCandidateDismissalStore('planning', client)
  await expect(store.dismissCandidate(scope, dismissal)).rejects.toMatchObject({ status: 502 })
  await expect(store.listDismissedCandidateIds(scope, dismissal.keepAfter)).rejects.toMatchObject({ status: 502 })
  expect(sent.some((command) => command.name === 'TransactWriteCommand')).toBe(false)
})

test('reads only dismissals still in force, even before the next write drops the lapsed ones', async () => {
  const row = storedRow({ dismissals: { lapsed: '2026-10-01T00:00:00.000Z', recent: '2026-11-20T00:00:00.000Z' } })
  const { client } = createClient(row)
  const ids = await new DynamoDbProjectDecisionCandidateDismissalStore('planning', client)
    .listDismissedCandidateIds(scope, '2026-11-03T00:00:00.000Z')
  expect([...ids]).toEqual(['recent'])
})

test('drops dismissals before the window and the oldest beyond the limit', () => {
  const old = new Map([['old', '2026-10-01T00:00:00.000Z'], ['recent', '2026-11-20T00:00:00.000Z']])
  const next = addProjectDecisionCandidateDismissal(old, 'new', '2026-12-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z')
  expect([...next.keys()]).toEqual(['new', 'recent'])

  const full = new Map(Array.from({ length: PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX }, (_, index) =>
    [`id${index}`, new Date(Date.UTC(2026, 10, 10, 0, index)).toISOString()]))
  const capped = addProjectDecisionCandidateDismissal(full, 'latest', '2026-12-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z')
  expect(capped.size).toBe(PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX)
  expect(capped.has('latest')).toBe(true)
  expect(capped.has('id0')).toBe(false)
})
