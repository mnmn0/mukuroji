import { describe, expect, test } from 'bun:test'
import type { AttributeValue } from '@aws-sdk/client-dynamodb'
import { QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  DynamoDbAgentRunStore,
  workItemCostLimitRecordKey,
  workItemCostReadRecordKey,
  type AgentRunDocumentClient,
  type AgentRunTransactItem,
} from './adapter-out/dynamodb/agent-run-store'
import { InMemoryAgentRunStore } from './adapter-out/in-memory/agent-run-store'
import { createActiveAgentRun, finishAgentRun, readStartAgentRunRequest, type StoredAgentRun } from './domain/agent-run'
import { agentUsageRunBucketRange } from './domain/agent-run-usage'
import {
  coversWorkItemAgentCostRunRange,
  fitsWorkItemAgentCostCheckpointRecordKey,
  isWorkItemCostLimitReached,
  readUpdateWorkItemAgentCostLimitRequest,
  resolveWorkItemCostLimit,
  WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES,
  WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS,
  workItemAgentCostRunBucketRange,
} from './domain/work-item-agent-cost-limit'
import { isSameWorkItemGeneration } from './domain/work-item-generation'
import { WORK_ITEM_AGENT_COST_MAX_RUNS } from '../../api/shared/agent-run-cost-limit'
import { calculateDynamoDbItemSize, DYNAMODB_MAX_ITEM_SIZE_BYTES } from '../../infrastructure/aws/dynamodb-attribute-codec'

const now = new Date('2026-12-15T00:00:00.000Z')

/** Creation generation of the Work Item the rows below were saved for. */
const generation = { createdAt: '2026-12-01T00:00:00.000Z', key: 'CORE-1' }

/**
 * Generation of a Work Item created under the same ID, in the same millisecond, after the one above was
 * deleted. Keys are never reused, so it is the key alone that tells the two creations apart.
 */
const successorGeneration = { createdAt: generation.createdAt, key: 'CORE-2' }

/**
 * Generation of a Work Item created under the same ID by a clock that went backwards across the delete
 * and the create, so its creation time sorts before its predecessor's.
 */
const earlierGeneration = { createdAt: '2026-11-20T00:00:00.000Z', key: 'CORE-3' }

/** Generation of a Work Item created before keys existed, which carries no key. */
const keylessGeneration = { createdAt: generation.createdAt }

/**
 * Captures commands and returns queued responses.
 *
 * @param responses - Responses returned in order; a function may throw instead.
 * @returns Fake client and the captured commands.
 */
function createClient(responses: Array<Awaited<ReturnType<AgentRunDocumentClient['send']>> | (() => never)> = []) {
  const commands: Parameters<AgentRunDocumentClient['send']>[0][] = []
  const client: AgentRunDocumentClient = {
    /**
     * Records the command and answers with the next queued response.
     *
     * @param command - Command the store sends.
     * @returns The queued response, or an empty response.
     */
    async send(command) {
      commands.push(command)
      const next = responses.shift()
      if (typeof next === 'function') return next()
      return next ?? {}
    },
  }
  return { client, commands }
}

/**
 * Builds a transaction cancellation with one reason per item.
 *
 * @param codes - Cancellation code of each item, in transaction order.
 * @returns A thrower for the fake client.
 */
function cancelled(codes: readonly string[]): () => never {
  return () => {
    throw Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: codes.map((Code) => ({ Code })),
    })
  }
}

/**
 * Reads the transaction items of a captured command.
 *
 * @param command - Captured command.
 * @returns Its transaction items.
 */
function transactItems(command: Parameters<AgentRunDocumentClient['send']>[0] | undefined) {
  if (!(command instanceof TransactWriteCommand)) throw new Error('Expected a transaction.')
  return command.input.TransactItems ?? []
}

/** A caller authorization check committed with a save. */
const callerCheck: AgentRunTransactItem = {
  ConditionCheck: {
    TableName: 'Members', Key: { pk: 'member' }, ConditionExpression: 'attribute_exists(pk)',
  },
}

/**
 * Builds the stored item, as DynamoDB attribute values, that a progress save writes: its key, and every
 * attribute the save's own `SET` clause assigns. The row is read from the command rather than listed
 * here, so an attribute or a key the save adds is measured with the rest.
 *
 * @param input - Input of the save's conditional update.
 * @returns The item with its key attributes and every attribute the save sets.
 */
function storedProgressItem(input: UpdateCommand['input']): Record<string, AttributeValue> {
  const key = input.Key
  if (key === undefined) throw new Error('The save has no key.')
  const names = input.ExpressionAttributeNames ?? {}
  const values = input.ExpressionAttributeValues ?? {}
  const assignments = /SET (?<assignments>.*?)(?: REMOVE .*)?$/u.exec(input.UpdateExpression ?? '')?.groups?.assignments
  if (assignments === undefined) throw new Error('The save sets no attribute.')
  const item: Record<string, AttributeValue> = Object.fromEntries(
    Object.entries(key).map(([name, value]) => [name, storedAttributeValue(value)]))
  for (const assignment of assignments.split(', ')) {
    const [namePlaceholder, valuePlaceholder] = assignment.split(' = ')
    const name = names[namePlaceholder ?? '']
    if (name === undefined) throw new Error(`${assignment} names no attribute.`)
    if (valuePlaceholder === undefined || !Object.hasOwn(values, valuePlaceholder)) {
      throw new Error(`${assignment} holds no value.`)
    }
    item[name] = storedAttributeValue(values[valuePlaceholder])
  }
  return item
}

/**
 * Converts one saved value, as DynamoDB stores it, so the measured row holds whatever the save writes.
 *
 * @param value - Value of a key or of an expression attribute.
 * @returns The value as a DynamoDB attribute value.
 */
function storedAttributeValue(value: unknown): AttributeValue {
  if (typeof value === 'string') return { S: value }
  if (typeof value === 'number') return { N: String(value) }
  if (Array.isArray(value)) return { L: value.map((entry: unknown) => ({ M: storedCheckpointAttributes(entry) })) }
  throw new Error('The saved value is of a type the row size is not measured for.')
}

/**
 * Converts every attribute of one saved checkpoint, as DynamoDB stores it, so the measured row holds
 * whatever the save writes.
 *
 * @param entry - One checkpoint of the save's `:runs` value.
 * @returns The checkpoint's attributes as DynamoDB attribute values.
 */
function storedCheckpointAttributes(entry: unknown): Record<string, AttributeValue> {
  if (typeof entry !== 'object' || entry === null) throw new Error('A checkpoint is malformed.')
  return Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, storedAttributeValue(value)]))
}

/**
 * Builds an active run of the Work Item the rows below belong to, as a cost added up over an open range
 * was counted from.
 *
 * @returns The run as the store holds it.
 */
function createCountedRun(): StoredAgentRun {
  return createActiveAgentRun({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'task-1',
    workItemGeneration: generation,
    assigneeUserId: 'demo@example.com',
    start: readStartAgentRunRequest({
      expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
    }),
    credentialId: 'agent-key',
    startRevision: 2,
    leaseMinutes: 30,
    now,
  })
}

/**
 * Condition check on the canonical Work Item row that the caller builds from the `work-items` module and
 * hands the store, asserting the Work Item still carries the generation the check counted for.
 */
const workItemCheck = {
  ConditionCheck: {
    TableName: 'TeamIssues',
    Key: { directoryTeamId: 'workspace-1#team#core', issueId: 'task-1' },
    ConditionExpression: 'createdAt = :expectedCreatedAt AND #key = :expectedKey',
    ExpressionAttributeNames: { '#key': 'key' },
    ExpressionAttributeValues: {
      ':expectedCreatedAt': successorGeneration.createdAt, ':expectedKey': successorGeneration.key,
    },
  },
}

/** Stored row of a Work Item that was only marked. */
const markedRow = {
  directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1',
  entityType: 'work-item-cost-limit', schemaVersion: 1, workspaceId: 'workspace-1',
  teamId: 'core', workItemId: 'task-1', revision: 0,
  reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(),
  workItemCreatedAt: generation.createdAt, workItemKey: generation.key,
}

/** Stored progress of a Work Item's AI cost reads. */
const progressRow = {
  directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-read#task-1',
  entityType: 'work-item-cost-read', schemaVersion: 1, workspaceId: 'workspace-1',
  teamId: 'core', workItemId: 'task-1', revision: 3, updatedAt: now.toISOString(),
  workItemCreatedAt: generation.createdAt, workItemKey: generation.key,
  runs: [{
    runId: 'run_00000000-0000-4000-8000-000000000001', bucketStart: '2026-12-14T00:00:00Z',
    recordKey: '2026-12-14T00:00:00Z#hash#claude-sonnet-5-5', costMicroUsd: 1_500, lateUsageSequence: 2,
  }],
}

describe('Work Item AI cost limit domain', () => {
  test('uses the Work Item limit before the Team limit, and no limit when neither is set', () => {
    expect(resolveWorkItemCostLimit({ workItemCostLimitMicroUsd: 5_000_000 }, undefined)).toBe(5_000_000)
    expect(resolveWorkItemCostLimit({ workItemCostLimitMicroUsd: 5_000_000 }, { limitMicroUsd: 9_000_000 })).toBe(9_000_000)
    expect(resolveWorkItemCostLimit({ workItemCostLimitMicroUsd: 5_000_000 }, {})).toBe(5_000_000)
    expect(resolveWorkItemCostLimit({}, undefined)).toBeUndefined()
  })

  test('always reads the bucket a run started in, unlike the range of the run list', () => {
    const startedAt = '2026-12-14T00:00:03.000Z'
    const run = { instanceIdHash: 'hash', startedAt, leaseExpiresAt: '2026-12-14T00:30:03.000Z' }
    // A run of a few seconds starts and finishes in one bucket, so the run list reads an empty range.
    const brief = { ...run, finishedAt: '2026-12-14T00:00:08.000Z' }
    expect(agentUsageRunBucketRange(brief)).toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:00:00Z' })
    expect(workItemAgentCostRunBucketRange(brief)).toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:00:10Z' })
    // A run over more than one bucket keeps the range of the run list.
    const longer = { ...run, finishedAt: '2026-12-14T00:00:25.000Z' }
    expect(agentUsageRunBucketRange(longer)).toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:00:20Z' })
    expect(workItemAgentCostRunBucketRange(longer)).toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:00:20Z' })
  })

  test('ends the range of a run the agent never closed at the lease it held', () => {
    const run = { instanceIdHash: 'hash', startedAt: '2026-12-14T00:00:03.000Z', leaseExpiresAt: '2026-12-14T00:30:03.000Z' }
    // A run that has not finished is read to its lease, not without an end: past the lease the Work Item
    // is no longer this instance's to hold, so the usage of its next run elsewhere is not counted here.
    expect(workItemAgentCostRunBucketRange(run)).toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:30:00Z' })
    // A run released or taken over after its lease ran out ends at the lease all the same, since its
    // finish says only when someone else closed it.
    expect(workItemAgentCostRunBucketRange({ ...run, finishedAt: '2026-12-14T02:00:00.000Z', finishedBy: 'lead@example.com' }))
      .toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:30:00Z' })
    // A run the agent closed itself ends where the agent said it ended, even long after its lease, so a
    // long quiet run keeps the whole usage it reported.
    expect(workItemAgentCostRunBucketRange({ ...run, finishedAt: '2026-12-14T02:00:00.000Z', finishedBy: 'agent' }))
      .toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T02:00:00Z' })
    // A lease that a clock skew left before the run's own start still leaves the first bucket.
    expect(workItemAgentCostRunBucketRange({ ...run, leaseExpiresAt: '2026-12-13T23:00:00.000Z' }))
      .toEqual({ from: '2026-12-14T00:00:00Z', until: '2026-12-14T00:00:10Z' })
  })

  test('reads a run as held whole only by a checkpoint at the exclusive end of the range it has now', () => {
    const range = workItemAgentCostRunBucketRange({
      instanceIdHash: 'hash',
      startedAt: '2026-12-14T00:00:03.000Z',
      finishedAt: '2026-12-14T00:10:03.000Z',
      leaseExpiresAt: '2026-12-14T00:30:03.000Z',
    })
    const { until } = range
    expect(until).toBe('2026-12-14T00:10:00Z')
    expect(coversWorkItemAgentCostRunRange({ bucketStart: until }, range)).toBe(true)
    // A checkpoint inside the range leaves rows to read, and a sort key at the range's end would have
    // counted rows of a bucket the range does not hold.
    expect(coversWorkItemAgentCostRunRange({ bucketStart: '2026-12-14T00:05:00Z' }, range)).toBe(false)
    expect(coversWorkItemAgentCostRunRange({ bucketStart: until, recordKey: `${until}#hash#model` }, range)).toBe(false)
    // A range that ends elsewhere now, later or earlier, is read again.
    expect(coversWorkItemAgentCostRunRange({ bucketStart: until }, { from: range.from, until: '2026-12-14T00:20:00Z' })).toBe(false)
    expect(coversWorkItemAgentCostRunRange({ bucketStart: until }, { from: range.from, until: '2026-12-14T00:05:00Z' })).toBe(false)
  })

  test('keeps a checkpoint sort key only within the bound that holds the progress row under the item limit', () => {
    expect(fitsWorkItemAgentCostCheckpointRecordKey(`2026-12-14T00:00:00Z#${'a'.repeat(64)}#claude-sonnet-5-5`)).toBe(true)
    expect(fitsWorkItemAgentCostCheckpointRecordKey('x'.repeat(WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES))).toBe(true)
    expect(fitsWorkItemAgentCostCheckpointRecordKey('x'.repeat(WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES + 1))).toBe(false)
    // A model name of multibyte characters counts as the bytes DynamoDB stores, not as its characters.
    const multibyte = 'あ'.repeat(Math.floor(WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES / 3))
    expect(fitsWorkItemAgentCostCheckpointRecordKey(multibyte)).toBe(true)
    expect(fitsWorkItemAgentCostCheckpointRecordKey(`${multibyte}あ`)).toBe(false)
  })

  test('keeps the mark in effect only while the effective limit is not above the marked one', () => {
    const marked = { reachedLimitMicroUsd: 5_000_000, workItemGeneration: generation }
    expect(isWorkItemCostLimitReached(marked, 5_000_000, generation)).toBe(true)
    // A lowered limit stays reached; a raised one lifts the mark without deleting it.
    expect(isWorkItemCostLimitReached(marked, 4_000_000, generation)).toBe(true)
    expect(isWorkItemCostLimitReached(marked, 5_000_001, generation)).toBe(false)
    expect(isWorkItemCostLimitReached(marked, undefined, generation)).toBe(false)
    expect(isWorkItemCostLimitReached({}, 5_000_000, generation)).toBe(false)
    expect(isWorkItemCostLimitReached(undefined, 5_000_000, generation)).toBe(false)
  })

  test('leaves the mark of a deleted Work Item out of effect for the one that reused its ID', () => {
    const marked = { reachedLimitMicroUsd: 5_000_000, workItemGeneration: generation }
    // The mark names the creation it was placed on; the successor under the same ID has none of its runs.
    // Both creates were stamped in the same millisecond, so only the key tells them apart.
    expect(isWorkItemCostLimitReached(marked, 5_000_000, successorGeneration)).toBe(false)
    // A Work Item created before keys existed is told apart by its creation time alone.
    expect(isWorkItemCostLimitReached({ reachedLimitMicroUsd: 5_000_000, workItemGeneration: keylessGeneration }, 5_000_000, generation))
      .toBe(false)
    expect(isWorkItemCostLimitReached(marked, 5_000_000, keylessGeneration)).toBe(false)
    expect(isWorkItemCostLimitReached(
      { reachedLimitMicroUsd: 5_000_000, workItemGeneration: keylessGeneration }, 5_000_000, keylessGeneration,
    )).toBe(true)
    // A mark without a generation is not in effect for any Work Item.
    expect(isWorkItemCostLimitReached({ reachedLimitMicroUsd: 5_000_000 }, 5_000_000, generation)).toBe(false)
  })

  test('tells two creations of one Work Item ID apart by the creation time and the key together', () => {
    expect(isSameWorkItemGeneration(generation, { ...generation })).toBe(true)
    // Two creates of one millisecond differ only by the key, which is never reused.
    expect(isSameWorkItemGeneration(generation, successorGeneration)).toBe(false)
    // A Work Item created before keys existed is not the keyed one created at the same instant.
    expect(isSameWorkItemGeneration(generation, keylessGeneration)).toBe(false)
    expect(isSameWorkItemGeneration(keylessGeneration, { createdAt: generation.createdAt })).toBe(true)
    expect(isSameWorkItemGeneration(generation, { ...generation, createdAt: earlierGeneration.createdAt })).toBe(false)
  })
})

describe('in-memory Work Item AI cost limit store', () => {
  test('marks a Work Item once per limit with its Project, raises the mark, and lists the Team rows', async () => {
    const store = new InMemoryAgentRunStore()
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toBeUndefined()

    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toEqual({
      teamId: 'core', workItemId: 'task-1', revision: 0, reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(),
      workItemGeneration: generation, projectId: 'refero',
    })
    // The same or a lower limit is not a new mark and leaves the row as it was.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, generation, 'other', 5_000_000, new Date()))
      .toBe('rejected')
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, generation, 'other', 1_000_000, new Date()))
      .toBe('rejected')
    // A check that read no mark, because another check of this Work Item placed a lower one after its
    // read, still raises the mark to the limit it found reached: a mark left below the limit in effect is
    // not in effect at all, so the Work Item would be refused every start and still be left out of the
    // agent context's cost-limited list.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'other', 6_000_000, new Date()))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 6_000_000, projectId: 'other' })
    // The same read of no mark does not lower a mark that is already at or above the limit it found.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 6_000_000, new Date()))
      .toBe('rejected')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 6_000_000, projectId: 'other' })
    // A raised limit that is reached again is a new mark, with the Project the Work Item has then.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, generation, undefined, 8_000_000, now))
      .toBe('written')
    const raised = await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')
    expect(raised).toMatchObject({ reachedLimitMicroUsd: 8_000_000 })
    expect(raised).not.toHaveProperty('projectId')

    await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-0', generation, undefined, 'refero', 5_000_000, now)
    expect((await store.listWorkItemCostLimits('workspace-1', 'core')).map((row) => row.workItemId)).toEqual(['task-0', 'task-1'])
    // Another Team of the same Workspace keeps its own rows.
    expect(await store.listWorkItemCostLimits('workspace-1', 'platform')).toEqual([])
  })

  test('keeps what a mark owes with that mark alone, and announces it at most once (ADR 0149)', async () => {
    const store = new InMemoryAgentRunStore()
    // A mark placed when its recipients could not be read records that it owes its announcement.
    expect(await store.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [], [], true,
    )).toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, announcementPending: true })

    // Only the mark the row carries can be announced: another limit, another time, or another generation
    // belongs to a mark this one is not.
    for (const stale of [
      { limit: 6_000_000, at: now.toISOString(), own: generation },
      { limit: 5_000_000, at: '2026-12-15T00:00:01.000Z', own: generation },
      { limit: 5_000_000, at: now.toISOString(), own: successorGeneration },
    ]) {
      expect(await store.announceWorkItemCostLimitMark('workspace-1', 'core', 'task-1', stale.own, stale.limit, stale.at))
        .toBe('rejected')
    }
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ announcementPending: true })

    // The first check to clear the flag announces the mark; every later one finds nothing owed.
    expect(await store.announceWorkItemCostLimitMark('workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString()))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).not.toHaveProperty('announcementPending')
    expect(await store.announceWorkItemCostLimitMark('workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString()))
      .toBe('rejected')

    // A mark that was announced drops what an earlier mark of the row owed, so the announcement never
    // outlives the mark it belonged to.
    await store.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-2', generation, undefined, 'refero', 5_000_000, now, undefined, [], [], true,
    )
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-2', generation, generation, 'refero', 8_000_000, now))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-2')).not.toHaveProperty('announcementPending')
    expect(await store.announceWorkItemCostLimitMark('workspace-1', 'core', 'task-2', generation, 8_000_000, now.toISOString()))
      .toBe('rejected')

    // A Work Item without a row owes nothing either.
    expect(await store.announceWorkItemCostLimitMark('workspace-1', 'core', 'task-3', generation, 5_000_000, now.toISOString()))
      .toBe('rejected')
  })

  test('saves a manager limit with revision CAS and replay, keeping the mark', async () => {
    const store = new InMemoryAgentRunStore()
    await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now)
    // The row the mark created is at revision 0, so a first save expects 0.
    const saved = await store.saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [],
    )
    expect(saved).toEqual({
      teamId: 'core', workItemId: 'task-1', revision: 1, limitMicroUsd: 9_000_000,
      reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(), workItemGeneration: generation, projectId: 'refero',
      updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    })
    // The same key and change replays; another change with the key, or a stale revision, is a conflict.
    expect(await store.saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [],
    )).toEqual(saved)
    await expect(store.saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 8_000_000 }, 'pm@example.com', now, 'mutation-1', [],
    )).rejects.toMatchObject({ category: 'conflict' })
    await expect(store.saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 8_000_000 }, 'pm@example.com', now, 'mutation-2', [],
    )).rejects.toMatchObject({ category: 'conflict', pointer: '/expectedRevision' })

    const removed = await store.saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 1, expectedWorkItemGeneration: generation, limitMicroUsd: null }, 'pm@example.com', now, 'mutation-3', [],
    )
    expect(removed).toMatchObject({ revision: 2, reachedLimitMicroUsd: 5_000_000, workItemGeneration: generation })
    expect(removed).not.toHaveProperty('limitMicroUsd')
    // A Work Item without a row gets one at revision 1.
    expect(await store.saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-2', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-4', [],
    )).toEqual({
      teamId: 'core', workItemId: 'task-2', revision: 1, limitMicroUsd: 9_000_000, updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    })
  })

  test('replaces the mark of a deleted Work Item and drops a predecessor write that lands late', async () => {
    const store = new InMemoryAgentRunStore()
    await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 8_000_000, now)
    // The Work Item created under the same ID is marked even at a lower limit, because the mark it
    // replaces belongs to the deleted one, whose cost is not its own. Both creates were stamped in the
    // same millisecond, so it is the key that makes the successor another generation.
    expect(await store
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration: successorGeneration })

    // A mark write of the deleted Work Item that lands after the successor was marked read the row
    // before that mark, so it read either its own generation or no mark at all, and neither is there now.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, generation, 'refero', 9_000_000, now))
      .toBe('rejected')
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 9_000_000, now))
      .toBe('rejected')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration: successorGeneration })

    // The successor's own mark still moves up within its generation, and also for a check that read the
    // predecessor's mark: the concurrent check that found the lower limit reached wrote first, so the
    // higher one must still raise it or the row would keep a mark below the limit in effect.
    expect(await store
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 6_000_000, now))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 6_000_000, workItemGeneration: successorGeneration })
    // That read of the predecessor does not lower the successor's mark either.
    expect(await store
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 6_000_000, now))
      .toBe('rejected')
    expect(await store
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', successorGeneration, successorGeneration, 'refero', 7_000_000, now))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 7_000_000, workItemGeneration: successorGeneration })

    // Nor does its Project record reach the successor's mark. The mark it names is the amount the
    // successor's mark holds and the Project it records, so only the generation keeps the write out.
    await store.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 7_000_000, 'refero', 'secret')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'refero' })
  })

  test('marks a successor whose creation generation sorts before the mark it replaces', async () => {
    const store = new InMemoryAgentRunStore()
    // A clock that went backwards across the delete and the create stamps the successor with a creation
    // time before its predecessor's. The mark stands on the generation the check read, not on the order
    // of the two times, so the successor still places it.
    await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 8_000_000, now)
    expect(await store
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', earlierGeneration, generation, 'refero', 5_000_000, now))
      .toBe('written')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration: earlierGeneration })
  })

  test('marks a Work Item only while every run its cost was counted over is still active (ADR 0149)', async () => {
    const store = new InMemoryAgentRunStore()
    const open = createCountedRun()
    store.seed(open)
    // The run whose open range the cost was added up over still holds that range, so the mark stands.
    expect(await store.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [], [open.runId],
    )).toBe('written')

    // The agent closed the run before its lease since it was counted, so its range ends earlier now and
    // the cost may hold usage the range no longer covers. No mark is placed from it; the next check
    // counts again over the range the run holds.
    store.seed(finishAgentRun(open, 'paused', 'agent', new Date(now.getTime() + 600_000)))
    expect(await store.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, generation, 'refero', 6_000_000, now, undefined, [], [open.runId],
    )).toBe('active-run-not-confirmed')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
    // A run the store no longer holds is not active either, so it fences the mark the same way.
    expect(await store.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, generation, 'refero', 6_000_000, now, undefined, [], ['run-gone'],
    )).toBe('active-run-not-confirmed')
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000 })

    // More runs than one transaction holds is never written, as the DynamoDB store cannot commit it.
    const tooMany = Array.from({ length: WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS + 1 }, () => open.runId)
    await expect(store.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, generation, 'refero', 6_000_000, now, undefined, [], tooMany,
    )).rejects.toBeInstanceOf(RangeError)
  })
})

describe('in-memory Work Item AI cost read progress store', () => {
  test('saves progress only from the revision it was read at, so a check that saved first keeps its progress', async () => {
    const store = new InMemoryAgentRunStore()
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-1')).toBeUndefined()
    const first = [{ runId: 'run-a', bucketStart: '2026-12-14T00:00:00Z', costMicroUsd: 10, lateUsageSequence: 0 }]
    const second = [{ runId: 'run-a', bucketStart: '2026-12-14T00:10:00Z', costMicroUsd: 25, lateUsageSequence: 1 }]
    expect(await store.saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, first, 0, now)).toBe('written')
    // A concurrent check that also read no progress loses, and the progress saved first stays.
    expect(await store.saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, second, 0, now)).toBe('rejected')
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
      .toEqual({ revision: 1, workItemGeneration: generation, runs: first })
    expect(await store.saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, second, 1, now)).toBe('written')
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
      .toEqual({ revision: 2, workItemGeneration: generation, runs: second })
    // Other Work Items keep their own progress.
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-2')).toBeUndefined()
  })
})

describe('DynamoDB Work Item AI cost limit store', () => {
  test('reads nothing for a Work Item without a row, and reads a marked row strongly', async () => {
    const empty = createClient([{}])
    expect(await new DynamoDbAgentRunStore(empty.client, 'AgentRuns').getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toBeUndefined()
    expect(empty.commands[0]?.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      ConsistentRead: true,
    })
    expect(workItemCostLimitRecordKey('task-1')).toBe('work-item-cost-limit#task-1')

    const marked = createClient([{ Item: markedRow }])
    expect(await new DynamoDbAgentRunStore(marked.client, 'AgentRuns').getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toEqual({
        teamId: 'core', workItemId: 'task-1', revision: 0, reachedLimitMicroUsd: 5_000_000,
        reachedAt: now.toISOString(), workItemGeneration: generation,
      })

    const inProject = createClient([{ Item: { ...markedRow, projectId: 'refero' } }])
    expect(await new DynamoDbAgentRunStore(inProject.client, 'AgentRuns').getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, projectId: 'refero' })

    // A mark placed when its recipients could not be read is read back as still owing its announcement.
    const owing = createClient([{ Item: { ...markedRow, announcementPending: true } }])
    expect(await new DynamoDbAgentRunStore(owing.client, 'AgentRuns').getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, announcementPending: true })
  })

  test('reads a manager limit and fails closed on a corrupt row', async () => {
    const saved = { ...markedRow, revision: 2, limitMicroUsd: 9_000_000, updatedAt: now.toISOString(), updatedBy: 'pm@example.com' }
    const client = createClient([{ Item: saved }])
    expect(await new DynamoDbAgentRunStore(client.client, 'AgentRuns').getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ revision: 2, limitMicroUsd: 9_000_000, updatedBy: 'pm@example.com' })
    for (const corrupt of [
      { entityType: 'agent-settings' },
      { schemaVersion: 2 },
      { workspaceId: 'workspace-2' },
      { teamId: 'other' },
      { workItemId: 'task-2' },
      { reachedLimitMicroUsd: 0 },
      { reachedLimitMicroUsd: '5000000' },
      { reachedAt: undefined },
      { limitMicroUsd: 1_000 },
      { revision: 1 },
      { projectId: '' },
      { projectId: 7 },
      // A mark names the Work Item generation it was placed on, and only a mark does.
      { workItemCreatedAt: undefined },
      { workItemCreatedAt: 'not a time' },
      // The generation is compared with the Work Item's creation time as text, so a value that parses
      // but is not the canonical millisecond form could never name the generation it was written for.
      { workItemCreatedAt: '2026-12-14T00:00:00Z' },
      { workItemCreatedAt: '2026-12-14T09:00:00.000+09:00' },
      { reachedLimitMicroUsd: undefined, reachedAt: undefined },
      { reachedLimitMicroUsd: undefined, reachedAt: undefined, workItemCreatedAt: undefined },
      // Only a Work Item created before keys existed has no key, and a stored one must be canonical.
      { workItemKey: 'core-1' },
      { workItemKey: 7 },
      // Only a mark records the Project, which this row breaks on its own: it keeps no mark and no
      // generation, so every other rule of the row still holds.
      {
        projectId: 'refero', reachedLimitMicroUsd: undefined, reachedAt: undefined,
        workItemCreatedAt: undefined, workItemKey: undefined,
      },
      // Only a mark can owe an announcement, and the flag is stored only while one is owed.
      { announcementPending: false },
      { announcementPending: 'true' },
      {
        announcementPending: true, reachedLimitMicroUsd: undefined, reachedAt: undefined,
        workItemCreatedAt: undefined, workItemKey: undefined,
      },
    ]) {
      const corruptClient = createClient([{ Item: { ...markedRow, ...corrupt } }])
      await expect(new DynamoDbAgentRunStore(corruptClient.client, 'AgentRuns')
        .getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
        .rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }
  })

  test('lists every page of the Team rows', async () => {
    /**
     * Builds the stored marked row of another Work Item of the Team.
     *
     * @param workItemId - Work Item ID the row belongs to.
     * @returns The row, with its sort key and Work Item ID set to that Work Item.
     */
    const row = (workItemId: string) => ({ ...markedRow, recordKey: workItemCostLimitRecordKey(workItemId), workItemId })
    // DynamoDB returns the whole key of the last row read, so the next page must start from all of it.
    const lastKey = { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#alpha' }
    const paged = createClient([
      { Items: [row('alpha')], LastEvaluatedKey: lastKey },
      { Items: [row('beta')] },
    ])
    expect((await new DynamoDbAgentRunStore(paged.client, 'AgentRuns').listWorkItemCostLimits('workspace-1', 'core'))
      .map((limit) => limit.workItemId)).toEqual(['alpha', 'beta'])
    expect(paged.commands[0]?.input).toMatchObject({
      ExpressionAttributeValues: { ':partition': 'workspace-1#team#core', ':prefix': 'work-item-cost-limit#' },
      ConsistentRead: true,
    })
    const nextPage = paged.commands[1]
    if (!(nextPage instanceof QueryCommand)) throw new Error('Each page must be a query.')
    expect(nextPage.input.ExclusiveStartKey).toEqual(lastKey)
  })

  test('marks under a compare-and-set on the generation it read, and reports an existing mark as not new', async () => {
    const announce: AgentRunTransactItem = { Put: { TableName: 'AuditEvents', Item: { pk: 'event' } } }
    const first = createClient([{}])
    expect(await new DynamoDbAgentRunStore(first.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [announce]))
      .toBe('written')
    const [mark, event, ...beyond] = transactItems(first.commands[0])
    // The event that announces a new mark commits only with it, and a mark of the Work Item's own
    // generation needs no condition check on the Work Item row.
    expect(event).toBe(announce)
    expect(beyond).toEqual([])
    expect(mark?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      // A check that read no mark marks the row while it still has none, or while it carries a lower
      // mark of the same generation, which a concurrent check of that generation placed after the read.
      // Both halves of the generation are compared, so a mark of a Work Item created under this ID in
      // the same millisecond is not read as this one's.
      ConditionExpression:
        'attribute_not_exists(#reached) OR (#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)',
      ExpressionAttributeNames: {
        '#reached': 'reachedLimitMicroUsd', '#revision': 'revision', '#projectId': 'projectId',
        '#workItemCreatedAt': 'workItemCreatedAt', '#workItemKey': 'workItemKey',
      },
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-limit', ':workspaceId': 'workspace-1', ':teamId': 'core', ':workItemId': 'task-1',
        ':zero': 0, ':limit': 5_000_000, ':reachedAt': now.toISOString(), ':projectId': 'refero',
        ':ownCreatedAt': generation.createdAt, ':ownKey': generation.key,
      },
    })
    expect(mark?.Update?.ExpressionAttributeValues).not.toHaveProperty(':expectedCreatedAt')

    // The generation the check read as its own only moves the mark up, under the same condition, since a
    // mark of that generation may also have been placed between the read and this write.
    const movedUp = createClient([{}])
    await new DynamoDbAgentRunStore(movedUp.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, { ...generation }, 'refero', 8_000_000, now)
    const moveUp = movedUp.commands[0]
    // A mark with nothing to commit beside it is a single conditional update, not a transaction.
    if (!(moveUp instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(moveUp.input).toMatchObject({
      ConditionExpression:
        'attribute_not_exists(#reached) OR (#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)',
      ExpressionAttributeValues: { ':limit': 8_000_000, ':ownCreatedAt': generation.createdAt, ':ownKey': generation.key },
    })
    expect(moveUp.input.ExpressionAttributeValues).not.toHaveProperty(':expectedCreatedAt')

    // Any other generation the check read is replaced, whichever way the two creation times sort, so a
    // successor stamped in the same millisecond and one stamped by a clock that went backwards both
    // replace their predecessor's mark. Such a check also raises a lower mark of its own generation,
    // which a concurrent check that read the same predecessor placed after the read; without that, the
    // row would keep a mark below the limit in effect and the agent context would leave the Work Item out.
    const replacements = [
      { own: successorGeneration, expected: generation },
      { own: generation, expected: successorGeneration },
      { own: earlierGeneration, expected: generation },
    ]
    for (const { own, expected } of replacements) {
      const replaced = createClient([{}])
      await new DynamoDbAgentRunStore(replaced.client, 'AgentRuns')
        .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', own, expected, 'refero', 5_000_000, now)
      expect(replaced.commands[0]?.input).toMatchObject({
        ConditionExpression: '(#workItemCreatedAt = :expectedCreatedAt AND #workItemKey = :expectedKey) OR ' +
          '(#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)',
        ExpressionAttributeValues: {
          ':ownCreatedAt': own.createdAt, ':ownKey': own.key,
          ':expectedCreatedAt': expected.createdAt, ':expectedKey': expected.key,
        },
      })
    }

    // A Work Item created before keys existed has no key, so its own mark requires the row to carry
    // none; its successor, which has one, replaces it all the same.
    const keyless = createClient([{}])
    await new DynamoDbAgentRunStore(keyless.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', keylessGeneration, undefined, 'refero', 5_000_000, now)
    const keylessMark = keyless.commands[0]
    if (!(keylessMark instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(keylessMark.input.ConditionExpression)
      .toBe('attribute_not_exists(#reached) OR (#workItemCreatedAt = :ownCreatedAt AND attribute_not_exists(#workItemKey) AND #reached < :limit)')
    expect(keylessMark.input.ExpressionAttributeValues).not.toHaveProperty(':ownKey')
    // The stale key of the generation it replaces is removed with the mark, as is the announcement an
    // earlier mark owed, which belongs to that mark alone.
    expect(keylessMark.input.UpdateExpression).toEndWith(' REMOVE #workItemKey, #announcementPending')
    const overKeyless = createClient([{}])
    await new DynamoDbAgentRunStore(overKeyless.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, keylessGeneration, 'refero', 5_000_000, now)
    const overKeylessMark = overKeyless.commands[0]
    if (!(overKeylessMark instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(overKeylessMark.input.ConditionExpression)
      .toBe('(#workItemCreatedAt = :expectedCreatedAt AND attribute_not_exists(#workItemKey)) OR ' +
        '(#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)')
    expect(overKeylessMark.input.ExpressionAttributeValues).not.toHaveProperty(':expectedKey')

    const expression = mark?.Update?.UpdateExpression ?? ''
    // The generation the mark belongs to is written with it, so a later check can tell it apart.
    expect(expression).toContain('#workItemCreatedAt = :ownCreatedAt')
    expect(expression).toContain('#workItemKey = :ownKey')
    // A row the mark creates starts at revision 0; an existing row keeps its own revision and identity.
    expect(expression).toContain('#revision = if_not_exists(#revision, :zero)')
    expect(expression).toContain('#workItemId = if_not_exists(#workItemId, :workItemId)')
    // Each new mark records the Work Item's current Project, and never touches a manager's limit.
    expect(expression).toContain('#projectId = :projectId')
    // A mark that was announced, or that announces nothing, owes nothing, so it drops what an earlier
    // mark of the row owed instead of leaving it to be announced for this mark as well.
    expect(expression).toEndWith(' REMOVE #announcementPending')
    expect(expression).not.toContain('#announcementPending = :pending')
    expect(mark?.Update?.ExpressionAttributeValues).not.toHaveProperty(':pending')
    expect(expression).not.toContain('limitMicroUsd')
    // A Work Item without a Project drops the Project an earlier mark recorded.
    const withoutProject = createClient([{}])
    await new DynamoDbAgentRunStore(withoutProject.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, { ...generation }, undefined, 8_000_000, now)
    const removal = withoutProject.commands[0]
    if (!(removal instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(removal.input.UpdateExpression).toEndWith(' REMOVE #projectId, #announcementPending')
    expect(removal.input.ExpressionAttributeValues).not.toHaveProperty(':projectId')

    // A mark whose check could not read whom to tell records that it still owes its announcement, and
    // commits alone: the Work Item is limited whether or not anyone could be told (ADR 0149).
    const owing = createClient([{}])
    expect(await new DynamoDbAgentRunStore(owing.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [], [], true))
      .toBe('written')
    const owed = owing.commands[0]
    if (!(owed instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(owed.input.UpdateExpression).toContain('#announcementPending = :pending')
    expect(owed.input.UpdateExpression).not.toContain('REMOVE')
    expect(owed.input.ExpressionAttributeValues).toMatchObject({ ':pending': true })

    const repeated = createClient([cancelled(['ConditionalCheckFailed', 'None'])])
    expect(await new DynamoDbAgentRunStore(repeated.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, { ...generation }, 'refero', 5_000_000, now, undefined, [announce]))
      .toBe('rejected')

    // A failed announcement is not mistaken for an existing mark: neither commits, and the caller sees the error.
    const eventFailed = createClient([cancelled(['None', 'ConditionalCheckFailed'])])
    await expect(new DynamoDbAgentRunStore(eventFailed.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, { ...generation }, 'refero', 5_000_000, now, undefined, [announce]))
      .rejects.toThrow('cancelled')
  })

  test('announces a mark that owed one only while the row still carries that mark (ADR 0149)', async () => {
    const announce: AgentRunTransactItem = { Put: { TableName: 'AuditEvents', Item: { pk: 'event' } } }
    const client = createClient([{}])
    expect(await new DynamoDbAgentRunStore(client.client, 'AgentRuns').announceWorkItemCostLimitMark(
      'workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString(), workItemCheck, [announce],
    )).toBe('written')
    const [cleared, check, event, ...beyond] = transactItems(client.commands[0])
    // The announcement commits with the clearing of what the mark owes and, like every announcement, with
    // the condition check on the canonical Work Item row.
    expect(check).toBe(workItemCheck)
    expect(event).toBe(announce)
    expect(beyond).toEqual([])
    expect(cleared?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      UpdateExpression: 'REMOVE #announcementPending',
      // Only the mark the row carries is announced: the limit, the time, and both halves of the
      // generation together name it, so a mark raised or replaced since holds nothing here.
      ConditionExpression: 'attribute_exists(#announcementPending) AND #reached = :limit AND #reachedAt = :reachedAt AND ' +
        '#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey',
      ExpressionAttributeValues: {
        ':limit': 5_000_000, ':reachedAt': now.toISOString(),
        ':ownCreatedAt': generation.createdAt, ':ownKey': generation.key,
      },
    })

    // A mark of a Work Item created before keys existed requires the row to carry no key either.
    const keyless = createClient([{}])
    await new DynamoDbAgentRunStore(keyless.client, 'AgentRuns')
      .announceWorkItemCostLimitMark('workspace-1', 'core', 'task-1', keylessGeneration, 5_000_000, now.toISOString())
    const keylessClearing = keyless.commands[0]
    // A mark that turns out to tell nobody gives up what it owes with a single conditional update.
    if (!(keylessClearing instanceof UpdateCommand)) throw new Error('The clearing must be a conditional update.')
    expect(keylessClearing.input.ConditionExpression).toBe(
      'attribute_exists(#announcementPending) AND #reached = :limit AND #reachedAt = :reachedAt AND ' +
      '#workItemCreatedAt = :ownCreatedAt AND attribute_not_exists(#workItemKey)',
    )
    expect(keylessClearing.input.ExpressionAttributeValues).not.toHaveProperty(':ownKey')

    // A row that owes nothing any more, because another check announced the mark or a new mark replaced
    // it, leaves the event unwritten.
    const taken = createClient([cancelled(['ConditionalCheckFailed', 'None', 'None'])])
    expect(await new DynamoDbAgentRunStore(taken.client, 'AgentRuns').announceWorkItemCostLimitMark(
      'workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString(), workItemCheck, [announce],
    )).toBe('rejected')
    const alone = createClient([() => {
      throw Object.assign(new Error('refused'), { name: 'ConditionalCheckFailedException' })
    }])
    expect(await new DynamoDbAgentRunStore(alone.client, 'AgentRuns')
      .announceWorkItemCostLimitMark('workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString()))
      .toBe('rejected')

    // A Work Item deleted and created again under the same ID since the mark was placed leaves its
    // successor's assignee and managers untold.
    const replaced = createClient([cancelled(['None', 'ConditionalCheckFailed', 'None'])])
    expect(await new DynamoDbAgentRunStore(replaced.client, 'AgentRuns').announceWorkItemCostLimitMark(
      'workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString(), workItemCheck, [announce],
    )).toBe('generation-not-confirmed')

    // A second announcement of the same mark would reuse the event's key, which its own write refuses;
    // the caller logs it and the row keeps what it owes for the next check.
    const duplicated = createClient([cancelled(['None', 'None', 'ConditionalCheckFailed'])])
    await expect(new DynamoDbAgentRunStore(duplicated.client, 'AgentRuns').announceWorkItemCostLimitMark(
      'workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString(), workItemCheck, [announce],
    )).rejects.toThrow('cancelled')
  })

  test('reports a failure that may pass on retry as retryable, and passes other failures on', async () => {
    /**
     * Builds a store whose only request fails.
     *
     * @param failure - Value the request throws.
     * @returns The store.
     */
    const failing = (failure: unknown, before: Parameters<typeof createClient>[0] = []) => new DynamoDbAgentRunStore(createClient([...before, () => {
      throw failure
    }]).client, 'AgentRuns')
    const unavailable = { category: 'temporarily_unavailable', status: 503 }
    /**
     * Lists each cost limit request, to send through a store whose request fails.
     *
     * @param failure - Value each request throws.
     * @returns One request per store method, sent when called.
     */
    const requests = (failure: unknown) => [
      () => failing(failure).getWorkItemCostLimit('workspace-1', 'core', 'task-1'),
      () => failing(failure).listWorkItemCostLimits('workspace-1', 'core'),
      () => failing(failure).markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now),
      () => failing(failure).announceWorkItemCostLimitMark('workspace-1', 'core', 'task-1', generation, 5_000_000, now.toISOString()),
      () => failing(failure).recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'refero', 'secret'),
      () => failing(failure).saveWorkItemCostLimit(
        'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [callerCheck],
      ),
      // The receipt read after a save whose revision check failed.
      () => failing(failure, [cancelled(['ConditionalCheckFailed', 'ConditionalCheckFailed', 'None'])]).saveWorkItemCostLimit(
        'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [callerCheck],
      ),
      () => failing(failure).getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'),
      () => failing(failure).saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, [], 0, now),
    ]
    for (const transient of [
      Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }),
      Object.assign(new Error('throttled'), { name: 'ThrottlingException' }),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    ]) {
      for (const send of requests(transient)) await expect(send()).rejects.toMatchObject(unavailable)
    }
    // A mark or a save that a competing transaction cancelled may pass on retry too; a failed condition may not.
    /**
     * Builds a DynamoDB store whose client answers with the given responses in order.
     *
     * @param responses - Responses the fake client returns, one per command.
     * @returns The store under test.
     */
    const store = (responses: Parameters<typeof createClient>[0]) => new DynamoDbAgentRunStore(createClient(responses).client, 'AgentRuns')
    await expect(store([cancelled(['TransactionConflict', 'None'])])
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [callerCheck]))
      .rejects.toMatchObject(unavailable)
    await expect(store([cancelled(['None', 'None', 'TransactionConflict'])]).saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [callerCheck],
    )).rejects.toMatchObject(unavailable)
    // While another transaction holds the row or the receipt, it may be the first send of the same save, so
    // a condition that failed beside it does not tell yet that the key committed nothing (ADR 0149).
    const contested: Parameters<typeof createClient>[0][] = [
      [cancelled(['TransactionConflict', 'TransactionConflict', 'ConditionalCheckFailed'])],
      [cancelled(['ConditionalCheckFailed', 'TransactionConflict', 'None']), {}],
    ]
    for (const responses of contested) {
      await expect(store(responses).saveWorkItemCostLimit(
        'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [callerCheck],
      )).rejects.toMatchObject(unavailable)
    }
    await expect(store([cancelled(['ConditionalCheckFailed', 'TransactionConflict'])])
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [callerCheck]))
      .resolves.toBe('rejected')
    const validation = Object.assign(new Error('bad request'), { name: 'ValidationException' })
    for (const send of requests(validation)) await expect(send()).rejects.toBe(validation)
  })

  test('saves a manager limit with revision CAS, a receipt, and the caller checks, keeping the mark', async () => {
    const savedRow = { ...markedRow, revision: 1, limitMicroUsd: 9_000_000, updatedAt: now.toISOString(), updatedBy: 'pm@example.com' }
    const client = createClient([{}, { Item: savedRow }])
    const saved = await new DynamoDbAgentRunStore(client.client, 'AgentRuns').saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }, 'pm@example.com', now, 'mutation-1', [callerCheck],
    )
    expect(saved).toMatchObject({ revision: 1, limitMicroUsd: 9_000_000, reachedLimitMicroUsd: 5_000_000 })
    const [row, receipt, check] = transactItems(client.commands[0])
    expect(check).toBe(callerCheck)
    expect(row?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      // Revision 0 also matches a row that only a mark created.
      ConditionExpression: 'attribute_not_exists(#revision) OR #revision = :expectedRevision',
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-limit', ':workItemId': 'task-1',
        ':expectedRevision': 0, ':revision': 1, ':limit': 9_000_000, ':updatedAt': now.toISOString(), ':updatedBy': 'pm@example.com',
      },
    })
    const expression = row?.Update?.UpdateExpression ?? ''
    expect(expression).toContain('#limit = :limit')
    // The mark's fields are never written by a save, the generation among them: a row that named a
    // generation without a mark, or a mark without one, would fail the row's integrity check on read.
    expect(expression).not.toContain('reached')
    expect(expression).not.toContain('workItemCreatedAt')
    expect(expression).not.toContain('projectId')
    expect(receipt?.Put).toMatchObject({
      Item: {
        directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit-mutation#mutation-1',
        entityType: 'work-item-cost-limit-mutation', schemaVersion: 1, workspaceId: 'workspace-1', teamId: 'core',
        workItemId: 'task-1', workItemCreatedAt: generation.createdAt, workItemKey: generation.key,
        revision: 1, limitMicroUsd: 9_000_000, updatedBy: 'pm@example.com',
      },
      ConditionExpression: 'attribute_not_exists(recordKey)',
    })
    // The answer is the row read back strongly after the save.
    expect(client.commands[1]?.input).toMatchObject({
      Key: { recordKey: 'work-item-cost-limit#task-1' }, ConsistentRead: true,
    })

    // Removing the limit returns the Work Item to the Team limit; a later revision must match exactly.
    const removal = createClient([{}, { Item: { ...savedRow, revision: 2, limitMicroUsd: undefined } }])
    await new DynamoDbAgentRunStore(removal.client, 'AgentRuns').saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', { expectedRevision: 1, expectedWorkItemGeneration: generation, limitMicroUsd: null }, 'pm@example.com', now, 'mutation-2', [],
    )
    const [removedRow, removedReceipt] = transactItems(removal.commands[0])
    expect(removedRow?.Update?.ConditionExpression).toBe('#revision = :expectedRevision')
    expect(removedRow?.Update?.UpdateExpression).toEndWith(' REMOVE #limit')
    expect(removedRow?.Update?.ExpressionAttributeValues).not.toHaveProperty(':limit')
    expect(removedReceipt?.Put?.Item).not.toHaveProperty('limitMicroUsd')
  })

  test('reads a save receipt strongly, so a retry is told apart from a new save before it is saved', async () => {
    const receipt = {
      directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit-mutation#mutation-1',
      entityType: 'work-item-cost-limit-mutation', schemaVersion: 1, workspaceId: 'workspace-1', teamId: 'core',
      workItemId: 'task-1', workItemCreatedAt: generation.createdAt, workItemKey: generation.key,
      revision: 1, limitMicroUsd: 9_000_000, updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    }
    const client = createClient([{ Item: receipt }, {}])
    const store = new DynamoDbAgentRunStore(client.client, 'AgentRuns')
    expect(await store.getWorkItemCostLimitReceipt('workspace-1', 'core', 'mutation-1'))
      .toEqual({ workItemId: 'task-1', workItemGeneration: generation, revision: 1, limitMicroUsd: 9_000_000 })
    expect(client.commands[0]?.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit-mutation#mutation-1' },
      ConsistentRead: true,
    })
    // A key no save used has no receipt, so the save that follows is a new one.
    expect(await store.getWorkItemCostLimitReceipt('workspace-1', 'core', 'mutation-2')).toBeUndefined()
  })

  test('replays a committed save key, and refuses a reused key, a stale revision, and a changed access', async () => {
    const update = { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }
    const receipt = {
      directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit-mutation#mutation-1',
      entityType: 'work-item-cost-limit-mutation', schemaVersion: 1, workspaceId: 'workspace-1', teamId: 'core',
      workItemId: 'task-1', workItemCreatedAt: generation.createdAt, workItemKey: generation.key,
      revision: 1, limitMicroUsd: 9_000_000, updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    }
    // The row moved on after the save, so the replay answers with the row as it is now.
    const current = { ...markedRow, revision: 2, limitMicroUsd: 7_000_000, updatedAt: now.toISOString(), updatedBy: 'other@example.com' }
    const replay = createClient([cancelled(['ConditionalCheckFailed', 'ConditionalCheckFailed', 'None']), { Item: receipt }, { Item: current }])
    expect(await new DynamoDbAgentRunStore(replay.client, 'AgentRuns').saveWorkItemCostLimit(
      'workspace-1', 'core', 'task-1', update, 'pm@example.com', now, 'mutation-1', [callerCheck],
    )).toMatchObject({ revision: 2, limitMicroUsd: 7_000_000 })
    expect(replay.commands[1]?.input).toMatchObject({
      Key: { recordKey: 'work-item-cost-limit-mutation#mutation-1' }, ConsistentRead: true,
    })

    /**
     * Saves a Work Item limit through a store whose client answers with the given responses in order.
     *
     * @param responses - Responses the fake client returns, one per command.
     * @param change - The limit update to save.
     * @returns The saved limit state.
     */
    const save = (responses: Parameters<typeof createClient>[0], change = update) => new DynamoDbAgentRunStore(createClient(responses).client, 'AgentRuns')
      .saveWorkItemCostLimit('workspace-1', 'core', 'task-1', change, 'pm@example.com', now, 'mutation-1', [callerCheck])
    const reused = [cancelled(['ConditionalCheckFailed', 'ConditionalCheckFailed', 'None']), { Item: receipt }]
    await expect(save(reused, { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 8_000_000 })).rejects.toMatchObject({
      category: 'conflict', message: expect.stringContaining('Idempotency-Key'),
    })
    // The same change for the Work Item that took the ID since is another save, not a retry.
    await expect(save(
      [cancelled(['None', 'ConditionalCheckFailed', 'None']), { Item: receipt }],
      { ...update, expectedWorkItemGeneration: successorGeneration },
    )).rejects.toMatchObject({ category: 'conflict', message: expect.stringContaining('Idempotency-Key') })
    await expect(save([cancelled(['ConditionalCheckFailed', 'None', 'None']), {}])).rejects.toMatchObject({
      category: 'conflict', pointer: '/expectedRevision',
    })
    await expect(save([cancelled(['None', 'None', 'ConditionalCheckFailed'])])).rejects.toMatchObject({
      category: 'conflict', message: expect.stringContaining('access'),
    })
    await expect(save([cancelled(['ConditionalCheckFailed', 'ConditionalCheckFailed', 'None']), { Item: { ...receipt, revision: 0 } }]))
      .rejects.toMatchObject({ category: 'temporarily_unavailable' })
  })

  test('validates a manager change of the Work Item limit', () => {
    expect(readUpdateWorkItemAgentCostLimitRequest({ expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 }))
      .toEqual({ expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: 9_000_000 })
    expect(readUpdateWorkItemAgentCostLimitRequest({ expectedRevision: 3, expectedWorkItemGeneration: generation, limitMicroUsd: null }))
      .toEqual({ expectedRevision: 3, expectedWorkItemGeneration: generation, limitMicroUsd: null })
    // A Work Item created before keys existed has none.
    const keyless = { expectedRevision: 0, expectedWorkItemGeneration: { createdAt: generation.createdAt }, limitMicroUsd: null }
    expect(readUpdateWorkItemAgentCostLimitRequest(keyless)).toEqual(keyless)
    const valid = { expectedRevision: 0, expectedWorkItemGeneration: generation, limitMicroUsd: null }
    for (const [body, pointer] of [
      [{ ...valid, expectedRevision: -1 }, '/expectedRevision'],
      [{ ...valid, expectedRevision: 1.5 }, '/expectedRevision'],
      [{ ...valid, expectedRevision: undefined }, '/expectedRevision'],
      [{ ...valid, expectedWorkItemGeneration: undefined }, '/expectedWorkItemGeneration'],
      [{ ...valid, expectedWorkItemGeneration: generation.createdAt }, '/expectedWorkItemGeneration'],
      [{ ...valid, expectedWorkItemGeneration: { key: generation.key } }, '/expectedWorkItemGeneration'],
      [{ ...valid, expectedWorkItemGeneration: { ...generation, key: null } }, '/expectedWorkItemGeneration'],
      [{ ...valid, expectedWorkItemGeneration: { ...generation, revision: 1 } }, '/expectedWorkItemGeneration'],
      [{ ...valid, limitMicroUsd: undefined }, '/limitMicroUsd'],
      [{ ...valid, limitMicroUsd: 0 }, '/limitMicroUsd'],
      // A limit is a whole number of cents, like the Team limit.
      [{ ...valid, limitMicroUsd: 9_000_001 }, '/limitMicroUsd'],
      [{ ...valid, limitMicroUsd: '9000000' }, '/limitMicroUsd'],
      [{ ...valid, reachedLimitMicroUsd: 1 }, '/reachedLimitMicroUsd'],
    ] as const) {
      expect(() => readUpdateWorkItemAgentCostLimitRequest(body)).toThrow(expect.objectContaining({ category: 'validation_failed', pointer }))
    }
    expect(() => readUpdateWorkItemAgentCostLimitRequest(null)).toThrow(expect.objectContaining({ category: 'validation_failed' }))
  })

  test('records the current Project of a mark only while the mark and the recorded Project are unchanged', async () => {
    const moved = createClient([{}])
    await new DynamoDbAgentRunStore(moved.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'refero', 'secret')
    const command = moved.commands[0]
    if (!(command instanceof UpdateCommand)) throw new Error('The Project must be a conditional update.')
    expect(command.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      UpdateExpression: 'SET #projectId = :projectId',
      // The write carries no deadline, so a check that stopped waiting for it may leave it in flight; the
      // Project it read is a condition so that it cannot undo a further move another check recorded.
      ConditionExpression:
        '#reached = :limit AND #workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #projectId = :expectedProjectId',
      ExpressionAttributeValues: {
        ':limit': 5_000_000, ':ownCreatedAt': generation.createdAt, ':ownKey': generation.key,
        ':expectedProjectId': 'refero', ':projectId': 'secret',
      },
    })

    const removed = createClient([{}])
    await new DynamoDbAgentRunStore(removed.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'refero', undefined)
    const removal = removed.commands[0]
    if (!(removal instanceof UpdateCommand)) throw new Error('The Project must be a conditional update.')
    expect(removal.input.UpdateExpression).toBe('REMOVE #projectId')
    expect(removal.input.ExpressionAttributeValues).not.toHaveProperty(':projectId')

    // A mark of a Work Item that had no Project records one only while it still has none.
    const first = createClient([{}])
    await new DynamoDbAgentRunStore(first.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, undefined, 'refero')
    const firstRecord = first.commands[0]
    if (!(firstRecord instanceof UpdateCommand)) throw new Error('The Project must be a conditional update.')
    expect(firstRecord.input).toMatchObject({
      ConditionExpression:
        '#reached = :limit AND #workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND attribute_not_exists(#projectId)',
      ExpressionAttributeValues: {
        ':limit': 5_000_000, ':ownCreatedAt': generation.createdAt, ':ownKey': generation.key, ':projectId': 'refero',
      },
    })
    expect(firstRecord.input.ExpressionAttributeValues).not.toHaveProperty(':expectedProjectId')

    // A mark placed meanwhile already recorded the Project, so the write gives way without an error.
    const raced = createClient([() => {
      throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
    }])
    await new DynamoDbAgentRunStore(raced.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'refero', 'secret')

    const memory = new InMemoryAgentRunStore()
    await memory.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now)
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 4_000_000, 'refero', 'secret')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'refero' })
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'refero', 'secret')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'secret' })
    // A write of the Project before the move, held up until after the move was recorded, lands on a row
    // that no longer records the Project it read, so it writes nothing.
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'refero', 'refero')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'secret' })
    // A Work Item whose Project the mark recorded is not treated as one that recorded none.
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, undefined, 'refero')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'secret' })
    // Removing the record leaves a row that records none, which the next write must read as such.
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, 'secret', undefined)
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).not.toHaveProperty('projectId')
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', generation, 5_000_000, undefined, 'refero')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'refero' })
  })

  test('reads the AI cost read progress strongly and fails closed on a corrupt row', async () => {
    const empty = createClient([{}])
    expect(await new DynamoDbAgentRunStore(empty.client, 'AgentRuns').getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
      .toBeUndefined()
    expect(empty.commands[0]?.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-read#task-1' },
      ConsistentRead: true,
    })
    // The progress row does not share the limit rows' prefix, so listing those leaves it out.
    expect(workItemCostReadRecordKey('task-1').startsWith(workItemCostLimitRecordKey(''))).toBe(false)

    const saved = createClient([{ Item: progressRow }])
    expect(await new DynamoDbAgentRunStore(saved.client, 'AgentRuns').getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
      .toEqual({ revision: 3, workItemGeneration: generation, runs: progressRow.runs })
    const checkpoint = progressRow.runs[0]
    for (const corrupt of [
      { entityType: 'work-item-cost-limit' },
      { schemaVersion: 2 },
      { workspaceId: 'workspace-2' },
      { teamId: 'other' },
      { workItemId: 'task-2' },
      { recordKey: 'work-item-cost-read#task-2' },
      { revision: 0 },
      { updatedAt: undefined },
      // The generation the progress was read for is required; without it no checkpoint could be judged.
      { workItemCreatedAt: undefined },
      { workItemCreatedAt: 'not a time' },
      // Only the canonical millisecond form, which the generation comparison needs.
      { workItemCreatedAt: '2026-12-14T00:00:00Z' },
      { workItemKey: 'core-1' },
      { runs: undefined },
      { runs: [{ ...checkpoint, runId: 'not-a-run' }] },
      { runs: [{ ...checkpoint, bucketStart: '' }] },
      { runs: [{ ...checkpoint, bucketStart: undefined }] },
      // Only a bucket start as the usage store writes it: whole buckets, in UTC, without milliseconds.
      { runs: [{ ...checkpoint, bucketStart: '2026-12-14T00:00:05Z' }] },
      { runs: [{ ...checkpoint, bucketStart: '2026-12-14T00:00:00.000Z' }] },
      { runs: [{ ...checkpoint, bucketStart: '2026-12-14T00:00:00Z#hash#model' }] },
      { runs: [{ ...checkpoint, bucketStart: 'not a time' }] },
      { runs: [{ ...checkpoint, costMicroUsd: -1 }] },
      { runs: [{ ...checkpoint, costMicroUsd: 1.5 }] },
      // Only a sort key of the checkpoint's own bucket, within the length the row keeps.
      { runs: [{ ...checkpoint, recordKey: '2026-12-14T00:00:10Z#hash#claude-sonnet-5-5' }] },
      { runs: [{ ...checkpoint, recordKey: '2026-12-14T00:00:00Z' }] },
      { runs: [{ ...checkpoint, recordKey: 'hash#claude-sonnet-5-5' }] },
      { runs: [{ ...checkpoint, recordKey: 7 }] },
      { runs: [{ ...checkpoint, recordKey: `2026-12-14T00:00:00Z#${'x'.repeat(WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES)}` }] },
      { runs: [checkpoint, checkpoint] },
      { runs: [checkpoint, { ...checkpoint, lateUsageSequence: undefined }] },
    ]) {
      const corruptClient = createClient([{ Item: { ...progressRow, ...corrupt } }])
      await expect(new DynamoDbAgentRunStore(corruptClient.client, 'AgentRuns')
        .getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
        .rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }

    // A checkpoint without a late usage sequence is left out, so its run is read from its start.
    const other = { ...checkpoint, runId: 'run_00000000-0000-4000-8000-000000000002' }
    for (const lateUsageSequence of [undefined, -1, 1.5, '2']) {
      const unsequenced = createClient([{ Item: { ...progressRow, runs: [{ ...checkpoint, lateUsageSequence }, other] } }])
      expect(await new DynamoDbAgentRunStore(unsequenced.client, 'AgentRuns').getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
        .toEqual({ revision: 3, workItemGeneration: generation, runs: [other] })
    }
  })

  test('saves the AI cost read progress only from the revision it was read at', async () => {
    const created = createClient([{}])
    expect(await new DynamoDbAgentRunStore(created.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, progressRow.runs, 0, now)).toBe('written')
    const create = created.commands[0]
    if (!(create instanceof UpdateCommand)) throw new Error('The progress must be a conditional update.')
    expect(create.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-read#task-1' },
      ConditionExpression: 'attribute_not_exists(#revision)',
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-read', ':schemaVersion': 1, ':workspaceId': 'workspace-1', ':teamId': 'core',
        ':workItemId': 'task-1', ':revision': 1, ':runs': progressRow.runs, ':updatedAt': now.toISOString(),
        ':ownCreatedAt': generation.createdAt, ':ownKey': generation.key,
      },
    })

    const advanced = createClient([{}])
    await new DynamoDbAgentRunStore(advanced.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, progressRow.runs, 3, now)
    const advance = advanced.commands[0]
    if (!(advance instanceof UpdateCommand)) throw new Error('The progress must be a conditional update.')
    expect(advance.input).toMatchObject({
      ConditionExpression: '#revision = :expectedRevision',
      ExpressionAttributeValues: { ':revision': 4, ':expectedRevision': 3 },
    })

    // The checkpoints of every run a check reads fit in one row, at the longest run ID, the latest
    // bucket start, a sort key of the longest length kept, and the largest cost and late usage sequence.
    const largest = Array.from({ length: WORK_ITEM_AGENT_COST_MAX_RUNS }, (_unused, index) => ({
      runId: `run_ffffffff-ffff-4fff-bfff-${String(index).padStart(12, '0')}`,
      bucketStart: '9999-12-31T23:59:50Z',
      recordKey: `9999-12-31T23:59:50Z#${'f'.repeat(WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES - 21)}`,
      costMicroUsd: Number.MAX_SAFE_INTEGER - index,
      lateUsageSequence: Number.MAX_SAFE_INTEGER - index,
    }))
    const full = createClient([{}])
    await new DynamoDbAgentRunStore(full.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, largest, 1_000_000, now)
    const fullSave = full.commands[0]
    if (!(fullSave instanceof UpdateCommand)) throw new Error('The progress must be a conditional update.')
    const values = fullSave.input.ExpressionAttributeValues ?? {}
    expect(values[':runs']).toEqual(largest)
    expect(largest[0]?.recordKey).toHaveLength(WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES)
    expect(calculateDynamoDbItemSize(storedProgressItem(fullSave.input))).toBeLessThan(DYNAMODB_MAX_ITEM_SIZE_BYTES * 4 / 5)

    // A concurrent check saved first, so this save writes nothing and reports so without an error.
    const raced = createClient([() => {
      throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
    }])
    expect(await new DynamoDbAgentRunStore(raced.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', generation, progressRow.runs, 3, now)).toBe('rejected')
  })

  test('commits a write across generations with the canonical Work Item row, and writes nothing when that row changed', async () => {
    // The event that tells the Work Item's assignee and managers of a new mark, which commits with it.
    const announcement: AgentRunTransactItem = { Put: { TableName: 'AuditEvents', Item: { pk: 'cost-limit-reached' } } }

    // A mark that replaces another generation's commits with the Work Item row, so a Work Item deleted
    // and created again under this ID while the check ran cannot take the successor's mark, and tells
    // nobody of a limit the successor's runs never reached.
    const marked = createClient([{}])
    expect(await new DynamoDbAgentRunStore(marked.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now, workItemCheck, [announcement],
    )).toBe('written')
    const mark = marked.commands[0]
    if (!(mark instanceof TransactWriteCommand)) throw new Error('A mark across generations must be a transaction.')
    // The row's own write leads and the Work Item check follows it, so a cancellation tells the row's
    // condition from the check's however many writes the mark is announced with.
    expect(mark.input.TransactItems).toHaveLength(3)
    expect(mark.input.TransactItems?.[0]?.Update).toMatchObject({
      TableName: 'AgentRuns',
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: workItemCostLimitRecordKey('task-1') },
      ConditionExpression: '(#workItemCreatedAt = :expectedCreatedAt AND #workItemKey = :expectedKey) OR ' +
        '(#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)',
    })
    expect(mark.input.TransactItems?.[1]).toEqual(workItemCheck)
    expect(mark.input.TransactItems?.[2]).toEqual(announcement)

    // A save over another generation's progress commits the same way.
    const saved = createClient([{}])
    expect(await new DynamoDbAgentRunStore(saved.client, 'AgentRuns').saveWorkItemCostReadProgress(
      'workspace-1', 'core', 'task-1', successorGeneration, progressRow.runs, 3, now, workItemCheck,
    )).toBe('written')
    const save = saved.commands[0]
    if (!(save instanceof TransactWriteCommand)) throw new Error('A save across generations must be a transaction.')
    expect(save.input.TransactItems).toHaveLength(2)
    expect(save.input.TransactItems?.[0]?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: workItemCostReadRecordKey('task-1') },
      ConditionExpression: '#revision = :expectedRevision',
    })
    expect(save.input.TransactItems?.[1]).toEqual(workItemCheck)

    // The Work Item is no longer the generation the check counted for, so neither write lands and the
    // caller is told the generation was not confirmed rather than that another writer won the row. The
    // announcement is one item of the cancelled transaction, so nobody is told of the mark either.
    const stale = createClient([
      cancelled(['None', 'ConditionalCheckFailed', 'None']),
      cancelled(['None', 'ConditionalCheckFailed']),
    ])
    const staleStore = new DynamoDbAgentRunStore(stale.client, 'AgentRuns')
    expect(await staleStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now, workItemCheck, [announcement],
    )).toBe('generation-not-confirmed')
    expect(await staleStore.saveWorkItemCostReadProgress(
      'workspace-1', 'core', 'task-1', successorGeneration, progressRow.runs, 3, now, workItemCheck,
    )).toBe('generation-not-confirmed')

    // The row's own condition failed instead, so another writer holds the row and the write is only
    // rejected, which is the same outcome a single conditional write reports.
    const lost = createClient([
      cancelled(['ConditionalCheckFailed', 'None', 'None']),
      cancelled(['ConditionalCheckFailed', 'None']),
    ])
    const lostStore = new DynamoDbAgentRunStore(lost.client, 'AgentRuns')
    expect(await lostStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now, workItemCheck, [announcement],
    )).toBe('rejected')
    expect(await lostStore.saveWorkItemCostReadProgress(
      'workspace-1', 'core', 'task-1', successorGeneration, progressRow.runs, 3, now, workItemCheck,
    )).toBe('rejected')
  })

  test('commits an announced mark of the row\'s own generation with the canonical Work Item row', async () => {
    /** Condition check that asserts the Work Item still carries the generation the check counted for. */
    const ownGenerationCheck: AgentRunTransactItem = {
      ConditionCheck: {
        TableName: 'TeamIssues',
        Key: { directoryTeamId: 'workspace-1#team#core', issueId: 'task-1' },
        ConditionExpression: 'createdAt = :expectedCreatedAt AND #key = :expectedKey',
        ExpressionAttributeNames: { '#key': 'key' },
        ExpressionAttributeValues: { ':expectedCreatedAt': generation.createdAt, ':expectedKey': generation.key },
      },
    }
    /** The event that tells the Work Item's assignee and managers of a new mark. */
    const announcement: AgentRunTransactItem = { Put: { TableName: 'AuditEvents', Item: { pk: 'cost-limit-reached' } } }

    // A mark that read no mark on the row keeps its own generation's condition, and still commits with
    // the Work Item row: the condition holds on a successor's row as well, so without the check the
    // announcement would reach a Work Item created under this ID while the check ran.
    const marked = createClient([{}])
    expect(await new DynamoDbAgentRunStore(marked.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, ownGenerationCheck, [announcement],
    )).toBe('written')
    const items = transactItems(marked.commands[0])
    expect(items).toHaveLength(3)
    expect(items[0]?.Update).toMatchObject({
      TableName: 'AgentRuns',
      ConditionExpression: 'attribute_not_exists(#reached) OR (#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)',
    })
    expect(items[1]).toEqual(ownGenerationCheck)
    expect(items[2]).toEqual(announcement)

    // The check sits at index 1 whichever generation the mark was read for, so the Work Item that was
    // replaced is told apart from a row another check wrote first, and nothing is announced either way.
    const stale = createClient([cancelled(['None', 'ConditionalCheckFailed', 'None'])])
    expect(await new DynamoDbAgentRunStore(stale.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, ownGenerationCheck, [announcement],
    )).toBe('generation-not-confirmed')
    const lost = createClient([cancelled(['ConditionalCheckFailed', 'None', 'None'])])
    expect(await new DynamoDbAgentRunStore(lost.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, ownGenerationCheck, [announcement],
    )).toBe('rejected')
  })

  test('commits a mark with a check that each run its cost was counted over is still active (ADR 0149)', async () => {
    /** Run the cost was added up for while it had not finished, whose range ends at its lease. */
    const openRunId = 'run_00000000-0000-4000-8000-000000000009'
    /** The check the mark commits with: the run row of this Team, asserted to be active still. */
    const activeRunCheck = {
      TableName: 'AgentRuns',
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: `agent-run#${openRunId}` },
      ConditionExpression: '#state = :active',
      ExpressionAttributeNames: { '#state': 'state' },
      ExpressionAttributeValues: { ':active': 'active' },
    }
    /** The event that tells the Work Item's assignee and managers of a new mark. */
    const announcement: AgentRunTransactItem = { Put: { TableName: 'AuditEvents', Item: { pk: 'cost-limit-reached' } } }

    // A mark of the Work Item's own generation that fences a run commits as a transaction, with the row's
    // own write leading, so a cancellation tells its condition from the run's.
    const marked = createClient([{}])
    expect(await new DynamoDbAgentRunStore(marked.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [], [openRunId],
    )).toBe('written')
    const items = transactItems(marked.commands[0])
    expect(items).toHaveLength(2)
    expect(items[0]?.Update).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: workItemCostLimitRecordKey('task-1') },
    })
    expect(items[1]?.ConditionCheck).toEqual(activeRunCheck)

    // The Work Item check keeps the place it has when it is the only one and the announcement keeps
    // the place after it, so the run checks follow both.
    const fenced = createClient([{}])
    expect(await new DynamoDbAgentRunStore(fenced.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now, workItemCheck,
      [announcement], [openRunId],
    )).toBe('written')
    const fencedItems = transactItems(fenced.commands[0])
    expect(fencedItems).toHaveLength(4)
    expect(fencedItems[1]).toEqual(workItemCheck)
    expect(fencedItems[2]).toEqual(announcement)
    expect(fencedItems[3]?.ConditionCheck).toEqual(activeRunCheck)

    // The run closed before its lease while the mark was being written, so the mark was left out, and
    // its announcement with it. It is told from a Work Item of another generation and from a row another
    // writer holds by its own index, however many items come before the run checks.
    const closed = createClient([
      cancelled(['None', 'ConditionalCheckFailed']),
      cancelled(['None', 'None', 'ConditionalCheckFailed']),
      cancelled(['None', 'None', 'None', 'ConditionalCheckFailed']),
    ])
    const closedStore = new DynamoDbAgentRunStore(closed.client, 'AgentRuns')
    expect(await closedStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [], [openRunId],
    )).toBe('active-run-not-confirmed')
    expect(await closedStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now, workItemCheck, [], [openRunId],
    )).toBe('active-run-not-confirmed')
    expect(await closedStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', successorGeneration, generation, 'refero', 5_000_000, now, workItemCheck,
      [announcement], [openRunId],
    )).toBe('active-run-not-confirmed')

    // The row's own condition failed instead, so another writer holds the row and the mark is rejected.
    const lost = createClient([cancelled(['ConditionalCheckFailed', 'None'])])
    expect(await new DynamoDbAgentRunStore(lost.client, 'AgentRuns').markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [], [openRunId],
    )).toBe('rejected')

    // A mark of a cost every range of which has settled fences no run and stays a single conditional
    // update, and more runs than one transaction holds is never sent.
    const plain = createClient([{}])
    const plainStore = new DynamoDbAgentRunStore(plain.client, 'AgentRuns')
    expect(await plainStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now,
    )).toBe('written')
    expect(plain.commands[0]).toBeInstanceOf(UpdateCommand)
    await expect(plainStore.markWorkItemCostLimitReached(
      'workspace-1', 'core', 'task-1', generation, undefined, 'refero', 5_000_000, now, undefined, [],
      Array.from({ length: WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS + 1 }, () => openRunId),
    )).rejects.toBeInstanceOf(RangeError)
    expect(plain.commands).toHaveLength(1)
  })
})
