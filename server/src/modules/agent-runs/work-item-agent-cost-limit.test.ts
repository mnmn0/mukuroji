import { describe, expect, test } from 'bun:test'
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  DynamoDbAgentRunStore,
  workItemCostLimitRecordKey,
  workItemCostReadRecordKey,
  type AgentRunDocumentClient,
} from './adapter-out/dynamodb/agent-run-store'
import { InMemoryAgentRunStore } from './adapter-out/in-memory/agent-run-store'
import {
  fitWorkItemCostCheckpoints,
  isWorkItemCostLimitReached,
  resolveWorkItemCostLimit,
  WORK_ITEM_AGENT_COST_READ_MAX_CHECKPOINT_BYTES,
} from './domain/work-item-agent-cost-limit'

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

/** Stored progress of a Work Item's AI cost reads. */
const progressRow = {
  directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-read#task-1',
  entityType: 'work-item-cost-read', schemaVersion: 1, workspaceId: 'workspace-1',
  teamId: 'core', workItemId: 'task-1', revision: 3, updatedAt: now.toISOString(),
  runs: [{ runId: 'run_00000000-0000-4000-8000-000000000001', recordKey: '2026-12-14T00:00:00Z#hash#model', costMicroUsd: 1_500 }],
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

describe('Work Item AI cost read progress size', () => {
  /**
   * Creates the checkpoint of one run at a usage key with a model name of the given characters.
   *
   * @param index - Run number, so each checkpoint has its own run ID.
   * @param model - Model name in the key.
   * @returns The checkpoint.
   */
  const checkpoint = (index: number, model: string) => ({
    runId: `run_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    recordKey: `2026-12-14T00:00:00Z#${'a'.repeat(64)}#${model}`,
    costMicroUsd: 1_000_000,
  })

  test('keeps the checkpoints of the newest 1,000 runs with ordinary model names', () => {
    const checkpoints = Array.from({ length: 1_000 }, (_unused, index) => checkpoint(index, 'claude-opus-5-5'))
    expect(fitWorkItemCostCheckpoints(checkpoints)).toEqual(checkpoints)
  })

  test('drops the checkpoints of the oldest runs that would make the row too large, counting multibyte names in bytes', () => {
    // 128 three-byte characters, the longest model name a usage key keeps.
    const checkpoints = Array.from({ length: 1_000 }, (_unused, index) => checkpoint(index, 'モ'.repeat(128)))
    const kept = fitWorkItemCostCheckpoints(checkpoints)
    expect(kept.length).toBeGreaterThan(400)
    expect(kept.length).toBeLessThan(1_000)
    expect(kept).toEqual(checkpoints.slice(0, kept.length))
    const encoder = new TextEncoder()
    const storedBytes = kept.reduce((total, entry) => total + encoder.encode(JSON.stringify(entry)).length, 0)
    expect(storedBytes).toBeLessThanOrEqual(WORK_ITEM_AGENT_COST_READ_MAX_CHECKPOINT_BYTES)
  })
})

describe('in-memory Work Item AI cost limit store', () => {
  test('marks a Work Item once per limit with its Project, raises the mark, and lists the Team rows', async () => {
    const store = new InMemoryAgentRunStore()
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toBeUndefined()

    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'refero', 5_000_000, now)).toBe(true)
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toEqual({
      teamId: 'core', workItemId: 'task-1', revision: 0, reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(), projectId: 'refero',
    })
    // The same or a lower limit is not a new mark and leaves the row as it was.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'other', 5_000_000, new Date())).toBe(false)
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'other', 1_000_000, new Date())).toBe(false)
    expect(await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString(), projectId: 'refero' })
    // A raised limit that is reached again is a new mark, with the Project the Work Item has then.
    expect(await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', undefined, 8_000_000, now)).toBe(true)
    const raised = await store.getWorkItemCostLimit('workspace-1', 'core', 'task-1')
    expect(raised).toMatchObject({ reachedLimitMicroUsd: 8_000_000 })
    expect(raised).not.toHaveProperty('projectId')

    await store.markWorkItemCostLimitReached('workspace-1', 'core', 'task-0', 'refero', 5_000_000, now)
    expect((await store.listWorkItemCostLimits('workspace-1', 'core')).map((row) => row.workItemId)).toEqual(['task-0', 'task-1'])
    // Another Team of the same Workspace keeps its own rows.
    expect(await store.listWorkItemCostLimits('workspace-1', 'platform')).toEqual([])
  })
})

describe('in-memory Work Item AI cost read progress store', () => {
  test('saves progress only from the revision it was read at, so a check that saved first keeps its progress', async () => {
    const store = new InMemoryAgentRunStore()
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-1')).toBeUndefined()
    const first = [{ runId: 'run-a', recordKey: '2026-12-14T00:00:00Z#hash#model', costMicroUsd: 10 }]
    const second = [{ runId: 'run-a', recordKey: '2026-12-14T00:10:00Z#hash#model', costMicroUsd: 25 }]
    expect(await store.saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', first, 0)).toBe(true)
    // A concurrent check that also read no progress loses, and the progress saved first stays.
    expect(await store.saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', second, 0)).toBe(false)
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-1')).toEqual({ revision: 1, runs: first })
    expect(await store.saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', second, 1)).toBe(true)
    expect(await store.getWorkItemCostReadProgress('workspace-1', 'core', 'task-1')).toEqual({ revision: 2, runs: second })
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
      .toEqual({ teamId: 'core', workItemId: 'task-1', revision: 0, reachedLimitMicroUsd: 5_000_000, reachedAt: now.toISOString() })

    const inProject = createClient([{ Item: { ...markedRow, projectId: 'refero' } }])
    expect(await new DynamoDbAgentRunStore(inProject.client, 'AgentRuns').getWorkItemCostLimit('workspace-1', 'core', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, projectId: 'refero' })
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
      // Only a mark records the Project.
      { projectId: 'refero', reachedLimitMicroUsd: undefined, reachedAt: undefined },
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
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'refero', 5_000_000, now)).toBe(true)
    const command = first.commands[0]
    if (!(command instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(command.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      ConditionExpression: 'attribute_not_exists(#reached) OR #reached < :limit',
      ExpressionAttributeNames: { '#reached': 'reachedLimitMicroUsd', '#revision': 'revision', '#projectId': 'projectId' },
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-limit', ':workspaceId': 'workspace-1', ':teamId': 'core', ':workItemId': 'task-1',
        ':zero': 0, ':limit': 5_000_000, ':reachedAt': now.toISOString(), ':projectId': 'refero',
      },
    })
    // A row the mark creates starts at revision 0; an existing row keeps its own revision and identity.
    expect(command.input.UpdateExpression).toContain('#revision = if_not_exists(#revision, :zero)')
    expect(command.input.UpdateExpression).toContain('#workItemId = if_not_exists(#workItemId, :workItemId)')
    // Each new mark records the Work Item's current Project.
    expect(command.input.UpdateExpression).toContain('#projectId = :projectId')
    expect(command.input.UpdateExpression).not.toContain('REMOVE')

    // A Work Item without a Project drops the Project an earlier mark recorded.
    const withoutProject = createClient([{}])
    await new DynamoDbAgentRunStore(withoutProject.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', undefined, 8_000_000, now)
    const removal = withoutProject.commands[0]
    if (!(removal instanceof UpdateCommand)) throw new Error('The mark must be a conditional update.')
    expect(removal.input.UpdateExpression).toEndWith(' REMOVE #projectId')
    expect(removal.input.ExpressionAttributeValues).not.toHaveProperty(':projectId')

    const repeated = createClient([() => {
      throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
    }])
    expect(await new DynamoDbAgentRunStore(repeated.client, 'AgentRuns')
      .markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'refero', 5_000_000, now)).toBe(false)

  })

  test('reports a failure that may pass on retry as retryable, and passes other failures on', async () => {
    /**
     * Builds a store whose only request fails.
     *
     * @param failure - Value the request throws.
     * @returns The store.
     */
    const failing = (failure: unknown) => new DynamoDbAgentRunStore(createClient([() => {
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
      () => failing(failure).markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'refero', 5_000_000, now),
      () => failing(failure).recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', 5_000_000, 'secret'),
      () => failing(failure).getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'),
      () => failing(failure).saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', [], 0, now),
    ]
    for (const transient of [
      Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }),
      Object.assign(new Error('throttled'), { name: 'ThrottlingException' }),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    ]) {
      for (const send of requests(transient)) await expect(send()).rejects.toMatchObject(unavailable)
    }
    const validation = Object.assign(new Error('bad request'), { name: 'ValidationException' })
    for (const send of requests(validation)) await expect(send()).rejects.toBe(validation)
  })

  test('records the current Project of a mark only while the mark is unchanged', async () => {
    const moved = createClient([{}])
    await new DynamoDbAgentRunStore(moved.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', 5_000_000, 'secret')
    const command = moved.commands[0]
    if (!(command instanceof UpdateCommand)) throw new Error('The Project must be a conditional update.')
    expect(command.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-limit#task-1' },
      UpdateExpression: 'SET #projectId = :projectId',
      ConditionExpression: '#reached = :limit',
      ExpressionAttributeValues: { ':limit': 5_000_000, ':projectId': 'secret' },
    })

    const removed = createClient([{}])
    await new DynamoDbAgentRunStore(removed.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', 5_000_000, undefined)
    const removal = removed.commands[0]
    if (!(removal instanceof UpdateCommand)) throw new Error('The Project must be a conditional update.')
    expect(removal.input.UpdateExpression).toBe('REMOVE #projectId')
    expect(removal.input.ExpressionAttributeValues).not.toHaveProperty(':projectId')

    // A mark placed meanwhile already recorded the Project, so the write gives way without an error.
    const raced = createClient([() => {
      throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
    }])
    await new DynamoDbAgentRunStore(raced.client, 'AgentRuns')
      .recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', 5_000_000, 'secret')

    const memory = new InMemoryAgentRunStore()
    await memory.markWorkItemCostLimitReached('workspace-1', 'core', 'task-1', 'refero', 5_000_000, now)
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', 4_000_000, 'secret')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'refero' })
    await memory.recordWorkItemCostLimitProject('workspace-1', 'core', 'task-1', 5_000_000, 'secret')
    expect(await memory.getWorkItemCostLimit('workspace-1', 'core', 'task-1')).toMatchObject({ projectId: 'secret' })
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
      .toEqual({ revision: 3, runs: progressRow.runs })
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
      { runs: undefined },
      { runs: [{ ...checkpoint, runId: 'not-a-run' }] },
      { runs: [{ ...checkpoint, recordKey: '' }] },
      { runs: [{ ...checkpoint, costMicroUsd: -1 }] },
      { runs: [{ ...checkpoint, costMicroUsd: 1.5 }] },
      { runs: [checkpoint, checkpoint] },
    ]) {
      const corruptClient = createClient([{ Item: { ...progressRow, ...corrupt } }])
      await expect(new DynamoDbAgentRunStore(corruptClient.client, 'AgentRuns')
        .getWorkItemCostReadProgress('workspace-1', 'core', 'task-1'))
        .rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }
  })

  test('saves the AI cost read progress only from the revision it was read at', async () => {
    const created = createClient([{}])
    expect(await new DynamoDbAgentRunStore(created.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', progressRow.runs, 0, now)).toBe(true)
    const create = created.commands[0]
    if (!(create instanceof UpdateCommand)) throw new Error('The progress must be a conditional update.')
    expect(create.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'work-item-cost-read#task-1' },
      ConditionExpression: 'attribute_not_exists(#revision)',
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-read', ':schemaVersion': 1, ':workspaceId': 'workspace-1', ':teamId': 'core',
        ':workItemId': 'task-1', ':revision': 1, ':runs': progressRow.runs, ':updatedAt': now.toISOString(),
      },
    })

    const advanced = createClient([{}])
    await new DynamoDbAgentRunStore(advanced.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', progressRow.runs, 3, now)
    const advance = advanced.commands[0]
    if (!(advance instanceof UpdateCommand)) throw new Error('The progress must be a conditional update.')
    expect(advance.input).toMatchObject({
      ConditionExpression: '#revision = :expectedRevision',
      ExpressionAttributeValues: { ':revision': 4, ':expectedRevision': 3 },
    })

    // A concurrent check saved first, so this save writes nothing and reports so without an error.
    const raced = createClient([() => {
      throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' })
    }])
    expect(await new DynamoDbAgentRunStore(raced.client, 'AgentRuns')
      .saveWorkItemCostReadProgress('workspace-1', 'core', 'task-1', progressRow.runs, 3, now)).toBe(false)
  })
})
