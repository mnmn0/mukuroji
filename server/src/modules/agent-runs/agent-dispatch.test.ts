import { describe, expect, test } from 'bun:test'
import { GetCommand } from '@aws-sdk/lib-dynamodb'
import { AGENT_RUN_DISPATCH_BLOCKED_REASONS } from '@mukuroji/contracts'
import { DynamoDbAgentRunStore, type AgentRunDocumentClient } from './adapter-out/dynamodb/agent-run-store'
import { InMemoryAgentRunStore, InMemoryTransactionCanceledError } from './adapter-out/in-memory/agent-run-store'
import {
  createAgentDispatch,
  decideAgentDispatchBlock,
  decideAgentDispatchExchange,
  deriveAgentDispatchId,
  isAgentDispatchPending,
  isWorkItemReadyForAgentRun,
  type AgentDispatchFacts,
  type StoredAgentDispatch,
} from './domain/agent-dispatch'

const now = new Date('2026-12-15T09:00:00.000Z')

/**
 * Builds a dispatch of Work Item `task-1` recorded at a given time.
 *
 * @param overrides - Fields to replace.
 * @param at - Recording time.
 * @returns The dispatch.
 */
function dispatchAt(overrides: Partial<StoredAgentDispatch> = {}, at = now): StoredAgentDispatch {
  return {
    ...createAgentDispatch({
      directoryId: 'workspace-1',
      teamId: 'core',
      dispatchId: 'dsp_00000000000000000000000000000001',
      workItemId: 'task-1',
      workItemKey: 'ABC-1',
      workItemCreatedAt: '2026-12-01T00:00:00.000Z',
      memberId: 'demo@example.com',
      repositoryId: '42',
      installationId: '7',
      repository: 'org/repo',
      correlationId: 'request-1',
      now: at,
    }),
    ...overrides,
  }
}

/** Facts under which a Work Item can be dispatched. */
const dispatchable: AgentDispatchFacts = {
  appConfigured: true,
  webAppOriginConfigured: true,
  repositoryCount: 1,
  callerIsAssignee: true,
  callerCanEdit: true,
  canIssuePersonalCredentials: true,
  acceptingNewRuns: true,
  runtimeAllowed: true,
  activeRun: false,
  ready: true,
  dispatchPending: false,
}

describe('dispatch domain', () => {
  test('derives the same ID for a resent request and another for any other dispatcher, Work Item, or key', () => {
    const input = { directoryId: 'workspace-1', teamId: 'core', workItemId: 'task-1', memberId: 'demo@example.com', idempotencyKey: 'key-1' }
    const id = deriveAgentDispatchId(input)
    expect(id).toMatch(/^dsp_[0-9a-f]{32}$/u)
    expect(deriveAgentDispatchId({ ...input })).toBe(id)
    expect(deriveAgentDispatchId({ ...input, memberId: 'other@example.com' })).not.toBe(id)
    expect(deriveAgentDispatchId({ ...input, workItemId: 'task-2' })).not.toBe(id)
    expect(deriveAgentDispatchId({ ...input, idempotencyKey: 'key-2' })).not.toBe(id)
  })

  test('records a sending dispatch that may be exchanged for 30 minutes once confirmed', () => {
    expect(dispatchAt()).toMatchObject({
      state: 'sending',
      createdAt: '2026-12-15T09:00:00.000Z',
      exchangeDeadline: '2026-12-15T09:30:00.000Z',
    })
  })

  test('reports the first blocked reason in contract order', () => {
    expect(decideAgentDispatchBlock(dispatchable)).toBeUndefined()
    const failing: Record<(typeof AGENT_RUN_DISPATCH_BLOCKED_REASONS)[number], Partial<AgentDispatchFacts>> = {
      'github-app-not-configured': { appConfigured: false },
      'web-app-origin-not-configured': { webAppOriginConfigured: false },
      'no-linked-repository': { repositoryCount: 0 },
      'not-assignee': { callerIsAssignee: false },
      'no-edit-access': { callerCanEdit: false },
      'personal-credentials-disabled': { canIssuePersonalCredentials: false },
      'not-accepting-runs': { acceptingNewRuns: false },
      'runtime-not-allowed': { runtimeAllowed: false },
      'active-run': { activeRun: true },
      'not-ready': { ready: false },
      'dispatch-pending': { dispatchPending: true },
    }
    for (const reason of AGENT_RUN_DISPATCH_BLOCKED_REASONS) {
      expect(decideAgentDispatchBlock({ ...dispatchable, ...failing[reason] })).toBe(reason)
    }
    // A Work Item an agent already works on reads as held, not as merely not ready.
    expect(decideAgentDispatchBlock({ ...dispatchable, activeRun: true, ready: false, dispatchPending: true })).toBe('active-run')
    // A pending dispatch is reported only while the Work Item is still ready.
    expect(decideAgentDispatchBlock({ ...dispatchable, ready: false, dispatchPending: true })).toBe('not-ready')
    // Without an App, nothing about the Work Item is reported.
    expect(decideAgentDispatchBlock({
      ...dispatchable, appConfigured: false, repositoryCount: 0, callerIsAssignee: false, ready: false,
    })).toBe('github-app-not-configured')
  })

  test('treats a Work Item as ready the way an Agent Run start does', () => {
    const settings = { readyStatusIds: [], requireAcceptanceCriteria: false }
    expect(isWorkItemReadyForAgentRun({ statusCategory: 'unstarted', workflowStatusId: 'todo', hasAcceptanceCriteria: false }, settings)).toBe(true)
    expect(isWorkItemReadyForAgentRun({ statusCategory: 'backlog', hasAcceptanceCriteria: false }, settings)).toBe(true)
    for (const statusCategory of ['started', 'completed', 'canceled']) {
      expect(isWorkItemReadyForAgentRun({ statusCategory, workflowStatusId: 'x', hasAcceptanceCriteria: true }, settings)).toBe(false)
    }
    const ready = { readyStatusIds: ['ready'], requireAcceptanceCriteria: true }
    expect(isWorkItemReadyForAgentRun({ statusCategory: 'unstarted', workflowStatusId: 'todo', hasAcceptanceCriteria: true }, ready)).toBe(false)
    expect(isWorkItemReadyForAgentRun({ statusCategory: 'unstarted', workflowStatusId: 'ready', hasAcceptanceCriteria: false }, ready)).toBe(false)
    expect(isWorkItemReadyForAgentRun({ statusCategory: 'unstarted', workflowStatusId: 'ready', hasAcceptanceCriteria: true }, ready)).toBe(true)
  })

  test('lets only a repository_dispatch run of the dispatch repository exchange a pending dispatch before its deadline', () => {
    const token = { repositoryId: '42', eventName: 'repository_dispatch' }
    const dispatch = dispatchAt({ state: 'dispatched' })
    expect(decideAgentDispatchExchange(dispatch, token, new Date('2026-12-15T09:29:59.999Z'))).toBeUndefined()
    expect(decideAgentDispatchExchange(dispatchAt(), token, now)).toBe('not-dispatched')
    expect(decideAgentDispatchExchange(undefined, token, now)).toBe('unknown-dispatch')
    expect(decideAgentDispatchExchange(dispatch, { ...token, repositoryId: '43' }, now)).toBe('repository-mismatch')
    expect(decideAgentDispatchExchange(dispatch, { ...token, eventName: 'workflow_dispatch' }, now)).toBe('event-mismatch')
    expect(decideAgentDispatchExchange(dispatchAt({ state: 'failed' }), token, now)).toBe('not-dispatched')
    expect(decideAgentDispatchExchange(dispatchAt({ state: 'exchanged', exchangedAt: now.toISOString() }), token, now)).toBe('not-dispatched')
    expect(decideAgentDispatchExchange(dispatch, token, new Date('2026-12-15T09:30:00.000Z'))).toBe('deadline-passed')
  })

  test('counts a claim as pending until it expires', () => {
    const claim = { workItemId: 'task-1', dispatchId: 'dsp_1', expiresAt: '2026-12-15T09:30:00.000Z' }
    expect(isAgentDispatchPending(undefined, now)).toBe(false)
    expect(isAgentDispatchPending(claim, now)).toBe(true)
    expect(isAgentDispatchPending(claim, new Date('2026-12-15T09:30:00.000Z'))).toBe(false)
  })
})

describe('in-memory dispatch store', () => {
  test('claims the Work Item for one pending dispatch at a time and lets a new one in after it expires', async () => {
    const store = new InMemoryAgentRunStore()
    const first = dispatchAt()
    store.applyTransactItems(store.createDispatchItems(first))
    expect(await store.getDispatch('workspace-1', 'core', first.dispatchId)).toEqual(first)
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toEqual({
      workItemId: 'task-1', dispatchId: first.dispatchId, expiresAt: first.exchangeDeadline,
    })

    // The same dispatch is never written twice, and another dispatch waits for the claim to expire.
    expect(() => store.applyTransactItems(store.createDispatchItems(first))).toThrow(InMemoryTransactionCanceledError)
    const early = dispatchAt({ dispatchId: 'dsp_00000000000000000000000000000002' }, new Date('2026-12-15T09:29:59.000Z'))
    expect(() => store.applyTransactItems(store.createDispatchItems(early))).toThrow(InMemoryTransactionCanceledError)
    expect(await store.getDispatch('workspace-1', 'core', early.dispatchId)).toBeUndefined()

    const late = dispatchAt({ dispatchId: 'dsp_00000000000000000000000000000003' }, new Date('2026-12-15T09:30:00.000Z'))
    store.applyTransactItems(store.createDispatchItems(late))
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toMatchObject({ dispatchId: late.dispatchId })
    // Another Work Item has its own claim.
    store.applyTransactItems(store.createDispatchItems(dispatchAt({ dispatchId: 'dsp_00000000000000000000000000000004', workItemId: 'task-2' })))
  })

  test('marks a dispatch failed and releases only its own claim', async () => {
    const store = new InMemoryAgentRunStore()
    const dispatch = dispatchAt()
    store.applyTransactItems(store.createDispatchItems(dispatch))
    store.applyTransactItems(store.createDispatchFailureItems(dispatch, true))
    expect(await store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).toMatchObject({ state: 'failed' })
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toBeUndefined()
    // A failure is recorded once.
    expect(() => store.applyTransactItems(store.createDispatchFailureItems(dispatch, true))).toThrow(InMemoryTransactionCanceledError)
  })

  test('marks a dispatch failed without touching a claim another dispatch took', async () => {
    const store = new InMemoryAgentRunStore()
    const dispatch = dispatchAt()
    store.applyTransactItems(store.createDispatchItems(dispatch))
    const later = dispatchAt({ dispatchId: 'dsp_00000000000000000000000000000009' }, new Date('2026-12-15T09:31:00.000Z'))
    store.applyTransactItems(store.createDispatchItems(later))
    expect(store.createDispatchFailureItems(dispatch, false)).toHaveLength(1)
    store.applyTransactItems(store.createDispatchFailureItems(dispatch, false))
    expect(await store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).toMatchObject({ state: 'failed' })
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toMatchObject({ dispatchId: later.dispatchId })
  })

  test('exchanges a dispatch once before its deadline and keeps its claim', async () => {
    const store = new InMemoryAgentRunStore()
    const sending = dispatchAt()
    store.applyTransactItems(store.createDispatchItems(sending))
    const early = new Date('2026-12-15T09:01:00.000Z')
    expect(() => store.applyTransactItems(store.createDispatchExchangeItems(sending, early))).toThrow(InMemoryTransactionCanceledError)
    store.applyTransactItems(store.createDispatchSentItems(sending, sending.repository))
    const dispatch: StoredAgentDispatch = { ...sending, state: 'dispatched' }
    const late = new Date('2026-12-15T09:30:00.000Z')
    expect(() => store.applyTransactItems(store.createDispatchExchangeItems(dispatch, late))).toThrow(InMemoryTransactionCanceledError)

    const exchangedAt = new Date('2026-12-15T09:05:00.000Z')
    store.applyTransactItems(store.createDispatchExchangeItems(dispatch, exchangedAt))
    expect(await store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).toEqual({
      ...dispatch, state: 'exchanged', exchangedAt: exchangedAt.toISOString(),
    })
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toMatchObject({ dispatchId: dispatch.dispatchId })
    expect(() => store.applyTransactItems(store.createDispatchExchangeItems(dispatch, exchangedAt))).toThrow(InMemoryTransactionCanceledError)
  })

  test('does not exchange a dispatch whose expired claim another dispatch took, even with an earlier exchange time', async () => {
    const store = new InMemoryAgentRunStore()
    const sending = dispatchAt()
    store.applyTransactItems(store.createDispatchItems(sending))
    store.applyTransactItems(store.createDispatchSentItems(sending, sending.repository))
    const dispatch: StoredAgentDispatch = { ...sending, state: 'dispatched' }
    // Another dispatch of the same Work Item reserved after this one's claim expired.
    const later = dispatchAt({ dispatchId: 'dsp_00000000000000000000000000000009' }, new Date(Date.parse(dispatch.exchangeDeadline) + 1_000))
    store.applyTransactItems(store.createDispatchItems(later))

    // The exchange read the dispatch, and took its time, before its deadline.
    const exchangedAt = new Date(Date.parse(dispatch.exchangeDeadline) - 1_000)
    expect(() => store.applyTransactItems(store.createDispatchExchangeItems(dispatch, exchangedAt))).toThrow(InMemoryTransactionCanceledError)
    expect(await store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).toMatchObject({ state: 'dispatched' })
  })

  test('leaves a later reservation with the same ID to the request that made it', async () => {
    const store = new InMemoryAgentRunStore()
    const earlier = dispatchAt()
    // The earlier reservation and its claim expired; a request with the same key reserved again.
    const later = dispatchAt({}, new Date('2026-12-16T09:01:00.000Z'))
    store.applyTransactItems(store.createDispatchItems(later))
    expect(() => store.applyTransactItems(store.createDispatchFailureItems(earlier, true))).toThrow(InMemoryTransactionCanceledError)
    expect(() => store.applyTransactItems(store.createDispatchSentItems(earlier, 'org/repo'))).toThrow(InMemoryTransactionCanceledError)
    expect(() => store.applyTransactItems(store.createDispatchRepositoryItems(earlier, 'org/renamed'))).toThrow(InMemoryTransactionCanceledError)
    expect(await store.getDispatch('workspace-1', 'core', later.dispatchId)).toEqual(later)
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toMatchObject({ expiresAt: later.exchangeDeadline })
  })
})

/**
 * Captures commands and answers reads with queued items.
 *
 * @param items - Items returned by reads, in order.
 * @returns Fake client and the captured commands.
 */
function createClient(items: Array<Record<string, unknown> | undefined>) {
  const commands: Parameters<AgentRunDocumentClient['send']>[0][] = []
  const client: AgentRunDocumentClient = {
    /**
     * Records the command and answers with the next queued item.
     *
     * @param command - Command the store sends.
     * @returns The queued item.
     */
    async send(command) {
      commands.push(command)
      const item = items.shift()
      return item === undefined ? {} : { Item: item }
    },
  }
  return { client, commands }
}

describe('DynamoDB dispatch store', () => {
  test('writes the dispatch and claim in the Team partition with conditions and a one-day TTL', () => {
    const store = new DynamoDbAgentRunStore(createClient([]).client, 'AgentRuns')
    const dispatch = dispatchAt()
    const [dispatchPut, claimPut] = store.createDispatchItems(dispatch)
    const ttl = Math.floor(now.getTime() / 1_000) + 86_400
    expect(dispatchPut?.Put).toMatchObject({
      TableName: 'AgentRuns',
      Item: {
        directoryTeamId: 'workspace-1#team#core',
        recordKey: `agent-dispatch#${dispatch.dispatchId}`,
        entityType: 'agent-dispatch',
        schemaVersion: 1,
        workspaceId: 'workspace-1',
        workItemKey: 'ABC-1',
        memberId: 'demo@example.com',
        state: 'sending',
        exchangeDeadline: '2026-12-15T09:30:00.000Z',
        usageExpiresAt: ttl,
      },
      ConditionExpression: 'attribute_not_exists(#recordKey)',
    })
    expect(claimPut?.Put).toMatchObject({
      Item: {
        directoryTeamId: 'workspace-1#team#core',
        recordKey: expect.stringMatching(/^agent-dispatch-claim#[A-Za-z0-9_-]{43}$/u),
        entityType: 'agent-dispatch-claim',
        workspaceId: 'workspace-1',
        dispatchId: dispatch.dispatchId,
        expiresAt: dispatch.exchangeDeadline,
        usageExpiresAt: ttl,
      },
      ConditionExpression: 'attribute_not_exists(#recordKey) OR #expiresAt <= :now',
      ExpressionAttributeValues: { ':now': dispatch.createdAt },
    })
  })

  test('reads a dispatch and its claim strongly and fails closed on a row of another scope', async () => {
    const dispatch = dispatchAt()
    const builder = new DynamoDbAgentRunStore(createClient([]).client, 'AgentRuns')
    const [dispatchPut, claimPut] = builder.createDispatchItems(dispatch)
    const dispatchRow = dispatchPut?.Put?.Item
    const claimRow = claimPut?.Put?.Item
    if (dispatchRow === undefined || claimRow === undefined) throw new Error('Expected the dispatch and claim rows.')

    const { client, commands } = createClient([dispatchRow, claimRow, undefined, { ...dispatchRow, workspaceId: 'workspace-2' }])
    const store = new DynamoDbAgentRunStore(client, 'AgentRuns')
    expect(await store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).toEqual(dispatch)
    expect(await store.getDispatchClaim('workspace-1', 'core', 'task-1')).toEqual({
      workItemId: 'task-1', dispatchId: dispatch.dispatchId, expiresAt: dispatch.exchangeDeadline,
    })
    expect(await store.getDispatch('workspace-1', 'core', 'dsp_absent')).toBeUndefined()
    await expect(store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).rejects.toMatchObject({ status: 503 })
    for (const command of commands) {
      expect(command).toBeInstanceOf(GetCommand)
      expect(command.input).toMatchObject({ ConsistentRead: true })
    }
  })

  test('exchanges a dispatch only from dispatched before its deadline, and reads exchangedAt back', async () => {
    const dispatch = dispatchAt()
    const builder = new DynamoDbAgentRunStore(createClient([]).client, 'AgentRuns')
    const exchangedAt = new Date('2026-12-15T09:05:00.000Z')
    const [exchangeUpdate, claimCheck] = builder.createDispatchExchangeItems(dispatch, exchangedAt)
    expect(claimCheck?.ConditionCheck).toEqual({
      TableName: 'AgentRuns',
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: expect.stringMatching(/^agent-dispatch-claim#/) },
      ConditionExpression: '#dispatchId = :dispatchId AND #expiresAt = :expiresAt',
      ExpressionAttributeNames: { '#dispatchId': 'dispatchId', '#expiresAt': 'expiresAt' },
      ExpressionAttributeValues: { ':dispatchId': dispatch.dispatchId, ':expiresAt': dispatch.exchangeDeadline },
    })
    expect(exchangeUpdate?.Update).toMatchObject({
      TableName: 'AgentRuns',
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: `agent-dispatch#${dispatch.dispatchId}` },
      UpdateExpression: 'SET #state = :exchanged, #exchangedAt = :now',
      ConditionExpression: '#state = :dispatched AND #exchangeDeadline > :now',
      ExpressionAttributeValues: { ':exchanged': 'exchanged', ':dispatched': 'dispatched', ':now': exchangedAt.toISOString() },
    })

    const [dispatchPut] = builder.createDispatchItems(dispatch)
    const row = dispatchPut?.Put?.Item
    if (row === undefined) throw new Error('Expected the dispatch row.')
    const exchanged = { ...row, state: 'exchanged', exchangedAt: exchangedAt.toISOString() }
    const { client } = createClient([exchanged, { ...row, state: 'exchanged' }, { ...row, exchangedAt: exchangedAt.toISOString() }])
    const store = new DynamoDbAgentRunStore(client, 'AgentRuns')
    expect(await store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).toEqual({
      ...dispatch, state: 'exchanged', exchangedAt: exchangedAt.toISOString(),
    })
    // exchangedAt is present exactly when the dispatch is exchanged.
    await expect(store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).rejects.toMatchObject({ status: 503 })
    await expect(store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).rejects.toMatchObject({ status: 503 })
  })

  test('fails closed on a time that is not in the form the writer stores', async () => {
    const dispatch = dispatchAt()
    const builder = new DynamoDbAgentRunStore(createClient([]).client, 'AgentRuns')
    const [dispatchPut, claimPut] = builder.createDispatchItems(dispatch)
    const dispatchRow = dispatchPut?.Put?.Item
    const claimRow = claimPut?.Put?.Item
    if (dispatchRow === undefined || claimRow === undefined) throw new Error('Expected the dispatch and claim rows.')
    // The same instant with an offset compares wrongly as a string in a condition.
    const offset = '2026-12-15T10:30:00+01:00'
    const { client } = createClient([{ ...dispatchRow, exchangeDeadline: offset }, { ...claimRow, expiresAt: offset }])
    const store = new DynamoDbAgentRunStore(client, 'AgentRuns')
    await expect(store.getDispatch('workspace-1', 'core', dispatch.dispatchId)).rejects.toMatchObject({ status: 503 })
    await expect(store.getDispatchClaim('workspace-1', 'core', 'task-1')).rejects.toMatchObject({ status: 503 })
  })

  test('confirms a dispatch only from sending this reservation, with the name the event went to', () => {
    const store = new DynamoDbAgentRunStore(createClient([]).client, 'AgentRuns')
    const dispatch = dispatchAt()
    const [update] = store.createDispatchSentItems(dispatch, 'acme/renamed')
    expect(update?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: `agent-dispatch#${dispatch.dispatchId}` },
      UpdateExpression: 'SET #state = :dispatched, #repository = :repository',
      ConditionExpression: '#state = :sending AND #createdAt = :createdAt',
      ExpressionAttributeValues: {
        ':dispatched': 'dispatched', ':sending': 'sending', ':repository': 'acme/renamed', ':createdAt': dispatch.createdAt,
      },
    })
  })

  test('marks a dispatch failed only from sending this reservation and deletes only the claim it took', () => {
    const store = new DynamoDbAgentRunStore(createClient([]).client, 'AgentRuns')
    const dispatch = dispatchAt()
    const [update, remove] = store.createDispatchFailureItems(dispatch, true)
    expect(update?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: `agent-dispatch#${dispatch.dispatchId}` },
      UpdateExpression: 'SET #state = :failed',
      ConditionExpression: '#state = :sending AND #createdAt = :createdAt',
      ExpressionAttributeValues: { ':createdAt': dispatch.createdAt },
    })
    expect(remove?.Delete).toMatchObject({
      ConditionExpression: '#dispatchId = :dispatchId AND #expiresAt = :expiresAt',
      ExpressionAttributeValues: { ':dispatchId': dispatch.dispatchId, ':expiresAt': dispatch.exchangeDeadline },
    })
  })
})
