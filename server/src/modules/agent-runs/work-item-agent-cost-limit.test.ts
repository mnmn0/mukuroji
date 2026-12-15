import { describe, expect, test } from 'bun:test'
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  DynamoDbAgentRunStore,
  workItemCostLimitRecordKey,
  type AgentRunDocumentClient,
} from './adapter-out/dynamodb/agent-run-store'
import { InMemoryAgentRunStore } from './adapter-out/in-memory/agent-run-store'
import { isWorkItemCostLimitReached, resolveWorkItemCostLimit } from './domain/work-item-agent-cost-limit'

const now = new Date('2026-12-15T00:00:00.000Z')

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

/** Stored row of a Work Item that was only marked. */
const markedRow = {
  directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1',
  entityType: 'work-item-cost-limit', schemaVersion: 1, workspaceId: 'workspace-1',
  teamId: 'core', workItemId: 'task-1', revision: 0,
  reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(),
}

describe('Work Item AI cost limit domain', () => {
  test('uses the Work Item limit before the Team limit, and no limit when neither is set', () => {
    expect(resolveWorkItemCostLimit({ workItemCostLimitMicroUsd: 5_000_000 }, undefined)).toBe(5_000_000)
    expect(resolveWorkItemCostLimit({ workItemCostLimitMicroUsd: 5_000_000 }, { limitMicroUsd: 9_000_000 })).toBe(9_000_000)
    expect(resolveWorkItemCostLimit({ workItemCostLimitMicroUsd: 5_000_000 }, {})).toBe(5_000_000)
    expect(resolveWorkItemCostLimit({}, undefined)).toBeUndefined()
  })

  test('keeps the mark in effect only while the effective limit is not above the marked one', () => {
    const marked = { reachedLimitMicroUsd: 5_000_000 }
    expect(isWorkItemCostLimitReached(marked, 5_000_000)).toBe(true)
    // A lowered limit stays reached; a raised one lifts the mark without deleting it.
    expect(isWorkItemCostLimitReached(marked, 4_000_000)).toBe(true)
    expect(isWorkItemCostLimitReached(marked, 5_000_001)).toBe(false)
    expect(isWorkItemCostLimitReached(marked, undefined)).toBe(false)
    expect(isWorkItemCostLimitReached({}, 5_000_000)).toBe(false)
    expect(isWorkItemCostLimitReached(undefined, 5_000_000)).toBe(false)
  })
})

describe('in-memory Work Item AI cost limit store', () => {
  test('marks a Work Item once per limit, raises the mark, and lists the Team rows', async () => {
    const store = new InMemoryAgentRunStore()
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toBeUndefined()

    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 5_000_000, now)).toBe(true)
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toEqual({
      teamId: 'core', workItemId: 'task-1', revision: 0, reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(),
    })
    // The same or a lower limit is not a new mark and leaves the row as it was.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 5_000_000, new Date())).toBe(false)
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 1_000_000, new Date())).toBe(false)
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString() })
    // A raised limit that is reached again is a new mark.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 8_000_000, now)).toBe(true)
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 8_000_000 })

    await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-0', 5_000_000, now)
    expect((await store.listWorkItemCostLimits('workspace-1', 'core')).map((row) => row.workItemId)).toEqual(['task-0', 'task-1'])
    // Another Team of the same Workspace keeps its own rows.
    expect(await store.listWorkItemCostLimits('workspace-1', 'platform')).toEqual([])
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
      .toEqual({ teamId: 'core', workItemId: 'task-1', revision: 0, reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString() })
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
    ]) {
      const corruptClient = createClient([{ Item: { ...markedRow, ...corrupt } }])
      await expect(new DynamoDbAgentRunStore(corruptClient.client, 'AgentRuns')
        .getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
        .rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }
  })

  test('lists every page of the Team rows', async () => {
    const row = (workItemId: string) => ({ ...markedRow, recordKey: workItemCostLimitRecordKey(workItemId), workItemId })
    const paged = createClient([
      { Items: [row('alpha')], LastEvaluatedKey: { recordKey: 'work-item-cost-limit#alpha' } },
      { Items: [row('beta')] },
    ])
    expect((await new DynamoDbAgentRunStore(paged.client, 'AgentRuns').listWorkItemCostLimits('workspace-1', 'core'))
      .map((limit) => limit.workItemId)).toEqual(['alpha', 'beta'])
    expect(paged.commands[0]?.input).toMatchObject({
      ExpressionAttributeValues: { ':partition': 'workspace-1#team#core', ':prefix': 'work-item-cost-limit#' },
      ConsistentRead: true,
    })
    expect(paged.commands[1]?.input).toMatchObject({ ExclusiveStartKey: { recordKey: 'work-item-cost-limit#alpha' } })
  })

  test('marks with a condition that only moves the mark up, and reports an existing mark as not new', async () => {
    const first = createClient([{}])
    expect(await new DynamoDbAgentRunStore(first.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 5_000_000, now)).toBe(true)
    const command = first.commands[0]
    if (!(command instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(command.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      ConditionExpression: 'attribute_not_exists(#reached) OR #reached < :limit',
      ExpressionAttributeNames: { '#reached': 'reachedLimitMicroUsd', '#revision': 'revision' },
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-limit', ':workspaceId': 'workspace-1', ':teamId': 'core', ':workItemId': 'task-1',
        ':zero': 0, ':limit': 5_000_000, ':reachedAt': now.toISOString(),
      },
    })
    // A row the mark creates starts at revision 0; an existing row keeps its own revision and identity.
    expect(command.input.UpdateExpression).toContain('#revision = if_not_exists(#revision, :zero)')
    expect(command.input.UpdateExpression).toContain('#workItemId = if_not_exists(#workItemId, :workItemId)')

    const repeated = createClient([() => {
      throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
    }])
    expect(await new DynamoDbAgentRunStore(repeated.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 5_000_000, now)).toBe(false)

    const throttled = createClient([() => {
      throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' })
    }])
    await expect(new DynamoDbAgentRunStore(throttled.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 5_000_000, now)).rejects.toThrow('throttled')
  })
})
