import { describe, expect, test } from 'bun:test'
import { hashAgentInstanceId } from './domain/agent-run'
import {
  AgentTelemetryFormatError,
  agentUsageRunBucketRange,
  combineAgentRunUsage,
  deriveAgentTelemetryBatchId,
  describeAgentTelemetryWarning,
  formatUsageBucketStart,
  groupAgentUsageBuckets,
  isAgentUsageBucketInRun,
  layoutAgentUsageBuckets,
  parseAgentTelemetryLogs,
  summarizeAgentUsage,
  summarizeFactoryUsage,
  UNKNOWN_AGENT_INSTANCE_HASH,
} from './domain/agent-run-usage'
import {
  AGENT_USAGE_BATCH_RECEIPT_DAYS,
  agentUsageRecordKey,
  DynamoDbAgentRunUsageStore,
  type AgentRunUsageDocumentClient,
  type AgentUsageCostPage,
} from './adapter-out/dynamodb/agent-run-usage-store'
import { InMemoryAgentRunUsageStore } from './adapter-out/in-memory/agent-run-usage-store'
import {
  isLateForWorkItemAgentCostCheckpoints,
  WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS,
  workItemAgentCostCheckpointBound,
} from './domain/work-item-agent-cost-limit'

const now = new Date('2026-11-22T18:00:00.000Z')

/**
 * Reads every page a store yields.
 *
 * @param pages - Pages of a usage cost read.
 * @returns The pages in the order they came.
 */
async function collectPages(pages: AsyncIterable<AgentUsageCostPage>): Promise<AgentUsageCostPage[]> {
  const read: AgentUsageCostPage[] = []
  for await (const page of pages) read.push(page)
  return read
}

/**
 * Converts a time to the OTLP nanosecond string.
 *
 * @param iso - ISO 8601 time.
 * @returns Epoch nanoseconds as a decimal string.
 */
function nanos(iso: string): string {
  return `${BigInt(Date.parse(iso)) * 1_000_000n}`
}

/**
 * Builds one Claude Code `api_request` log record in the OTLP JSON encoding.
 *
 * @param iso - Request time.
 * @param overrides - Attribute values to replace or add.
 * @returns OTLP `LogRecord`.
 */
function apiRequest(iso: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const values: Record<string, unknown> = {
    'event.name': { stringValue: 'api_request' },
    model: { stringValue: 'claude-sonnet-5-5' },
    input_tokens: { intValue: '120' },
    output_tokens: { intValue: '30' },
    cache_read_tokens: { intValue: '1000' },
    cache_creation_tokens: { intValue: '0' },
    cost_usd: { doubleValue: 0.0125 },
    prompt: { stringValue: 'secret prompt text' },
    ...overrides,
  }
  return {
    timeUnixNano: nanos(iso),
    body: { stringValue: 'claude_code.api_request' },
    attributes: Object.entries(values).map(([key, value]) => ({ key, value })),
  }
}

/**
 * Wraps log records in an export for one agent instance.
 *
 * @param records - Log records.
 * @param instanceId - Raw `mukuroji.agent_instance` value, or null to omit it.
 * @returns OTLP `ExportLogsServiceRequest`.
 */
function exportOf(records: unknown[], instanceId: string | null = 'laptop'): Record<string, unknown> {
  return {
    resourceLogs: [{
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'claude-code' } },
          ...(instanceId === null ? [] : [{ key: 'mukuroji.agent_instance', value: { stringValue: instanceId } }]),
        ],
      },
      scopeLogs: [{ scope: { name: 'com.anthropic.claude_code.events' }, logRecords: records }],
    }],
  }
}

describe('agent telemetry parsing', () => {
  test('reads only usage fields of api_request records and drops other events and content', () => {
    const parsed = parseAgentTelemetryLogs(exportOf([
      apiRequest('2026-11-22T17:05:12.500Z'),
      { timeUnixNano: nanos('2026-11-22T17:05:13Z'), body: { stringValue: 'claude_code.user_prompt' }, attributes: [{ key: 'prompt', value: { stringValue: 'x' } }] },
    ]), now)
    expect(parsed.rejectedRecords).toBe(0)
    expect(parsed.events).toEqual([{
      instanceIdHash: hashAgentInstanceId('laptop'),
      occurredAtMs: Date.parse('2026-11-22T17:05:12.500Z'),
      model: 'claude-sonnet-5-5',
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 1000,
      cacheCreationTokens: 0,
      costMicroUsd: 12_500,
      durationMs: 0,
    }])
    expect(JSON.stringify(parsed)).not.toContain('secret prompt text')
  })

  test('accepts numeric strings and event.timestamp, and a record attribute instance over the resource', () => {
    const record = apiRequest('2026-11-22T17:05:12Z', {
      input_tokens: { stringValue: '7' },
      cost_usd: { stringValue: '0.5' },
      'mukuroji.agent_instance': { stringValue: 'desktop' },
      'event.timestamp': { stringValue: '2026-11-22T17:06:00.000Z' },
    })
    delete record.timeUnixNano
    const [event] = parseAgentTelemetryLogs(exportOf([record]), now).events
    expect(event).toMatchObject({
      inputTokens: 7,
      costMicroUsd: 500_000,
      instanceIdHash: hashAgentInstanceId('desktop'),
      occurredAtMs: Date.parse('2026-11-22T17:06:00.000Z'),
    })
  })

  test('prefers cost_usd_micros over cost_usd', () => {
    const [event] = parseAgentTelemetryLogs(exportOf([apiRequest('2026-11-22T17:05:12Z', { cost_usd_micros: { intValue: '12345' } })]), now).events
    expect(event?.costMicroUsd).toBe(12_345)
  })

  test('marks usage without an instance as unknown', () => {
    const [event] = parseAgentTelemetryLogs(exportOf([apiRequest('2026-11-22T17:05:12Z')], null), now).events
    expect(event?.instanceIdHash).toBe(UNKNOWN_AGENT_INSTANCE_HASH)
  })

  test('warns when no record is an event the receiver reads, without rejecting them', () => {
    // Spans converted to logs in another convention, such as OpenInference or OTel GenAI, carry other names.
    const foreign = [
      { timeUnixNano: nanos('2026-11-22T17:05:12Z'), body: { stringValue: 'gen_ai.client.inference.operation.details' }, attributes: [] },
      { timeUnixNano: nanos('2026-11-22T17:05:13Z'), attributes: [{ key: 'event.name', value: { stringValue: 'codex.sse_event' } }] },
    ]
    const parsed = parseAgentTelemetryLogs(exportOf(foreign), now)
    expect(parsed).toMatchObject({ recordCount: 2, unrecognizedRecords: 2, rejectedRecords: 0, events: [], activityEvents: [] })
    expect(describeAgentTelemetryWarning(parsed)).toContain('None of the 2 log records')
    // One recognized record is enough to drop the warning; other Claude Code events are skipped quietly.
    const mixed = parseAgentTelemetryLogs(exportOf([...foreign, apiRequest('2026-11-22T17:05:14Z')]), now)
    expect(mixed).toMatchObject({ recordCount: 3, unrecognizedRecords: 2 })
    expect(describeAgentTelemetryWarning(mixed)).toBeUndefined()
    // An empty export is not a mistake.
    expect(describeAgentTelemetryWarning(parseAgentTelemetryLogs(exportOf([]), now))).toBeUndefined()
  })

  test('warns when accepted events name no agent instance', () => {
    const parsed = parseAgentTelemetryLogs(exportOf([
      apiRequest('2026-11-22T17:05:12Z'),
      { timeUnixNano: nanos('2026-11-22T17:05:13Z'), body: { stringValue: 'claude_code.user_prompt' }, attributes: [] },
    ], null), now)
    expect(describeAgentTelemetryWarning(parsed)).toBe(
      '2 accepted events named no mukuroji.agent_instance and cannot be matched to an Agent Run; ' +
        'set OTEL_RESOURCE_ATTRIBUTES=mukuroji.agent_instance=<the MCP MUKUROJI_MCP_INSTANCE_ID>.',
    )
    expect(describeAgentTelemetryWarning(parseAgentTelemetryLogs(exportOf([apiRequest('2026-11-22T17:05:12Z')]), now))).toBeUndefined()
  })

  test('rejects malformed usage and records outside the time window', () => {
    const parsed = parseAgentTelemetryLogs(exportOf([
      apiRequest('2026-11-22T17:05:12Z', { input_tokens: { intValue: '-1' } }),
      apiRequest('2026-11-22T17:05:12Z', { output_tokens: { doubleValue: 1.5 } }),
      apiRequest('2026-11-22T17:05:12Z', { cost_usd: { stringValue: 'NaN' } }),
      apiRequest('2026-11-10T00:00:00Z'),
      apiRequest('2026-11-22T19:00:00Z'),
      'not a record',
      apiRequest('2026-11-22T17:05:12Z'),
    ]), now)
    expect(parsed.rejectedRecords).toBe(6)
    expect(parsed.events).toHaveLength(1)
  })

  test('rejects a duration_ms that is present but not a scalar, and reads an absent one as 0', () => {
    const toolResult = (durationMs: unknown): Record<string, unknown> => ({
      timeUnixNano: nanos('2026-11-22T17:05:13Z'),
      body: { stringValue: 'claude_code.tool_result' },
      attributes: [
        { key: 'event.name', value: { stringValue: 'tool_result' } },
        { key: 'tool_name', value: { stringValue: 'Bash' } },
        ...(durationMs === undefined ? [] : [{ key: 'duration_ms', value: durationMs }]),
      ],
    })
    const malformed = { arrayValue: { values: [] } }
    const parsed = parseAgentTelemetryLogs(exportOf([
      apiRequest('2026-11-22T17:05:12Z', { duration_ms: malformed }),
      toolResult(malformed),
      toolResult(undefined),
    ]), now)
    expect(parsed.rejectedRecords).toBe(2)
    expect(parsed.events).toEqual([])
    expect(parsed.activityEvents.map((event) => event.durationMs)).toEqual([0])
  })

  test('accepts nothing from an export resent after its receipt expired', () => {
    // The newest event the receiver accepts is 5 minutes ahead; the receipt outlives the window for it.
    const exported = exportOf([apiRequest('2026-11-22T18:05:00Z'), apiRequest('2026-11-15T18:00:01Z')])
    expect(parseAgentTelemetryLogs(exported, now).events).toHaveLength(2)
    const receiptExpired = new Date(now.getTime() + AGENT_USAGE_BATCH_RECEIPT_DAYS * 86_400_000)
    const resent = parseAgentTelemetryLogs(exported, receiptExpired)
    expect(resent.events).toEqual([])
    expect(groupAgentUsageBuckets(resent.events)).toEqual([])
  })

  test('refuses bodies that are not log exports', () => {
    expect(() => parseAgentTelemetryLogs([], now)).toThrow(AgentTelemetryFormatError)
    expect(() => parseAgentTelemetryLogs({ resourceLogs: 'x' }, now)).toThrow(AgentTelemetryFormatError)
    const tooMany = Array.from({ length: 2_001 }, () => apiRequest('2026-11-22T17:05:12Z'))
    expect(() => parseAgentTelemetryLogs(exportOf(tooMany), now)).toThrow(AgentTelemetryFormatError)
  })

  test('strips the key separator and control characters from model names', () => {
    const [event] = parseAgentTelemetryLogs(exportOf([apiRequest('2026-11-22T17:05:12Z', { model: { stringValue: 'a#b\u0000c' } })]), now).events
    expect(event?.model).toBe('abc')
  })
})

describe('agent usage buckets and run attribution', () => {
  const events = parseAgentTelemetryLogs(exportOf([
    apiRequest('2026-11-22T17:05:01Z'),
    apiRequest('2026-11-22T17:05:09.999Z'),
    apiRequest('2026-11-22T17:05:10Z'),
  ]), now).events

  test('adds events together per 10-second bucket', () => {
    expect(formatUsageBucketStart(Date.parse('2026-11-22T17:05:19.999Z'))).toBe('2026-11-22T17:05:10Z')
    const buckets = groupAgentUsageBuckets(events)
    expect(buckets.map((bucket) => [bucket.bucketStart, bucket.requestCount, bucket.inputTokens])).toEqual([
      ['2026-11-22T17:05:00Z', 2, 240],
      ['2026-11-22T17:05:10Z', 1, 120],
    ])
  })

  test('gives a shared boundary bucket to the later of two consecutive runs only', () => {
    const instanceIdHash = hashAgentInstanceId('laptop')
    const first = { instanceIdHash, startedAt: '2026-11-22T17:00:00.000Z', finishedAt: '2026-11-22T17:05:04.000Z' }
    const second = { instanceIdHash, startedAt: '2026-11-22T17:05:06.000Z' }
    const boundary = { bucketStart: '2026-11-22T17:05:00Z', instanceIdHash }
    expect(isAgentUsageBucketInRun(boundary, first)).toBe(false)
    expect(isAgentUsageBucketInRun(boundary, second)).toBe(true)
    expect(isAgentUsageBucketInRun({ bucketStart: '2026-11-22T17:04:50Z', instanceIdHash }, first)).toBe(true)
    expect(isAgentUsageBucketInRun({ ...boundary, instanceIdHash: 'other' }, second)).toBe(false)
    expect(agentUsageRunBucketRange(first)).toEqual({ from: '2026-11-22T17:00:00Z', until: '2026-11-22T17:05:00Z' })
  })

  test('hides the cost unless asked, and combines runs', () => {
    const buckets = groupAgentUsageBuckets(events)
    const withoutCost = summarizeAgentUsage(buckets, false, false)
    expect(withoutCost).toEqual({
      inputTokens: 360, outputTokens: 90, cacheReadTokens: 3000, cacheCreationTokens: 0, requestCount: 3,
      models: ['claude-sonnet-5-5'], aiDurationMs: 0,
      byModel: [{ model: 'claude-sonnet-5-5', inputTokens: 360, outputTokens: 90, cacheReadTokens: 3000, cacheCreationTokens: 0, requestCount: 3, aiDurationMs: 0 }],
      hasMore: false,
    })
    const withCost = summarizeAgentUsage(buckets, true, true)
    expect(withCost?.estimatedCostMicroUsd).toBe(37_500)
    expect(summarizeAgentUsage([], true, false)).toBeUndefined()
    expect(summarizeAgentUsage([], true, true)).toMatchObject({ inputTokens: 0, requestCount: 0, hasMore: true })
    expect(combineAgentRunUsage([withCost, undefined, withCost])).toMatchObject({ inputTokens: 720, estimatedCostMicroUsd: 75_000, hasMore: true })
    expect(combineAgentRunUsage([undefined])).toBeUndefined()
  })

  test('keeps the bucket slots of an export when fewer of its events are accepted', () => {
    const all = groupAgentUsageBuckets(events)
    const layout = layoutAgentUsageBuckets(events, events.slice(1))
    expect(layout).toHaveLength(all.length)
    expect(layout.filter((bucket) => bucket !== undefined).length).toBeLessThanOrEqual(all.length)
    expect(layoutAgentUsageBuckets(events, [])).toEqual(all.map(() => undefined))
    expect(layoutAgentUsageBuckets(events, events)).toEqual(all)
  })

  test('derives the same batch ID for a retried export and a different one for other events', () => {
    expect(deriveAgentTelemetryBatchId('member', events)).toBe(deriveAgentTelemetryBatchId('member', [...events]))
    expect(deriveAgentTelemetryBatchId('member', events)).not.toBe(deriveAgentTelemetryBatchId('other', events))
    expect(deriveAgentTelemetryBatchId('member', events)).not.toBe(deriveAgentTelemetryBatchId('member', events.slice(1)))
  })
})

describe('agent usage stores', () => {
  const buckets = groupAgentUsageBuckets(parseAgentTelemetryLogs(exportOf([
    apiRequest('2026-11-22T17:05:01Z'),
    apiRequest('2026-11-22T17:05:11Z'),
    apiRequest('2026-11-22T17:05:21Z'),
  ]), now).events)

  test('the in-memory store adds batches once and reads half-open ranges', async () => {
    const store = new InMemoryAgentRunUsageStore()
    expect(await store.recordBatch('ws', 'member', 'batch', buckets)).toBe('recorded')
    expect(await store.recordBatch('ws', 'member', 'batch', buckets)).toBe('duplicate')
    expect(await store.recordBatch('ws', 'member', 'batch-2', buckets.slice(0, 1))).toBe('recorded')
    const laptop = hashAgentInstanceId('laptop')
    const page = await store.listMemberBuckets('ws', 'member', laptop, '2026-11-22T17:05:00Z', '2026-11-22T17:05:20Z', 10)
    expect(page.buckets.map((bucket) => [bucket.bucketStart, bucket.requestCount])).toEqual([
      ['2026-11-22T17:05:00Z', 2],
      ['2026-11-22T17:05:10Z', 1],
    ])
    expect((await store.listMemberBuckets('ws', 'member', laptop, '2026-11-22T17:05:00Z', undefined, 2)).hasMore).toBe(true)
    expect((await store.listMemberBuckets('ws', 'other', laptop, '2026-11-22T17:05:00Z', undefined, 2)).buckets).toEqual([])
    expect((await store.listMemberBuckets('ws', 'member', hashAgentInstanceId('desktop'), '2026-11-22T17:05:00Z', undefined, 2)).buckets).toEqual([])
  })

  test('the in-memory store counts other instances toward the scan bound like the DynamoDB store', async () => {
    const store = new InMemoryAgentRunUsageStore()
    const others = groupAgentUsageBuckets(parseAgentTelemetryLogs(exportOf(
      Array.from({ length: 6 }, (_, index) => apiRequest(`2026-11-22T17:04:${index}0Z`)),
      'desktop',
    ), now).events)
    expect(await store.recordBatch('ws', 'member', 'others', others)).toBe('recorded')
    expect(await store.recordBatch('ws', 'member', 'own', buckets)).toBe('recorded')
    const laptop = hashAgentInstanceId('laptop')
    expect(await store.listMemberBuckets('ws', 'member', laptop, '2026-11-22T17:04:00Z', undefined, 1)).toEqual({ buckets: [], hasMore: true })
    expect((await store.listMemberBuckets('ws', 'member', laptop, '2026-11-22T17:05:00Z', undefined, 1)).buckets).toHaveLength(1)
  })

  test('the DynamoDB store writes a receipt with ADD updates and treats a receipt conflict as a duplicate', async () => {
    const sent: unknown[] = []
    let conflict = false
    const client: AgentRunUsageDocumentClient = {
      async send(command) {
        sent.push(command.input)
        if (conflict) {
          throw Object.assign(new Error('cancelled'), {
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
          })
        }
        return {}
      },
    }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    expect(await store.recordBatch('ws', 'member', 'batch', buckets, now)).toBe('recorded')
    const input = sent[0]
    expect(input).toMatchObject({
      TransactItems: [
        {
          Put: {
            TableName: 'runs',
            Item: {
              directoryTeamId: 'ws#agent-usage-batch#member#member',
              recordKey: 'batch#0',
              workspaceId: 'ws',
              usageExpiresAt: Math.floor(now.getTime() / 1_000) + 8 * 86_400,
            },
            ConditionExpression: 'attribute_not_exists(recordKey)',
          },
        },
        {
          Update: {
            Key: { directoryTeamId: 'ws#agent-usage#member#member', recordKey: `2026-11-22T17:05:00Z#${hashAgentInstanceId('laptop')}#claude-sonnet-5-5` },
            ExpressionAttributeValues: { ':workspaceId': 'ws', ':inputTokens': 120, ':costMicroUsd': 12_500 },
          },
        },
        {},
        {},
        // The buckets ended almost an hour before the export arrived, so it raises the late usage sequence.
        {
          Update: {
            Key: { directoryTeamId: 'ws#agent-usage#member#member', recordKey: '#late-usage-sequence' },
            UpdateExpression: 'SET #entityType = :entityType, #workspaceId = :workspaceId, #memberKey = :memberKey ADD #lateUsageSequence :one',
            ExpressionAttributeValues: { ':entityType': 'agent-usage-late-sequence', ':workspaceId': 'ws', ':memberKey': 'member', ':one': 1 },
          },
        },
      ],
    })
    expect(JSON.stringify(input)).toContain('ADD #inputTokens :inputTokens')
    conflict = true
    expect(await store.recordBatch('ws', 'member', 'batch', buckets, now)).toBe('duplicate')
  })

  test('raises the late usage sequence only for buckets a cost checkpoint may have passed, and only when the export is stored', async () => {
    // The last bucket starts at 17:05:20 and ends at 17:05:30, so a check may pass it 15 minutes after that; usage in
    // it is late once received within the request slack of a minute before that check.
    const fresh = new Date('2026-11-22T17:19:29.000Z')
    const late = new Date('2026-11-22T17:19:30.000Z')
    const sent: unknown[] = []
    const client: AgentRunUsageDocumentClient = {
      /**
       * Records the command and answers with an empty response.
       *
       * @param command - Command the store sends.
       * @returns An empty response.
       */
      async send(command) {
        sent.push(command.input)
        return {}
      },
    }
    const dynamo = new DynamoDbAgentRunUsageStore(client, 'runs')
    await dynamo.recordBatch('ws', 'member', 'fresh', buckets.slice(2), fresh)
    await dynamo.recordBatch('ws', 'member', 'late', buckets.slice(2), late)
    /**
     * Tells whether a transaction raises the late usage sequence.
     *
     * @param input - The transaction the store sent.
     * @returns True when one of its items updates the sequence row.
     */
    const raises = (input: unknown) => JSON.stringify(input).includes('#late-usage-sequence')
    expect(sent.map(raises)).toEqual([false, true])
    // The update shares the transaction of the conditional receipt, so a replayed export adds nothing to it.
    expect(sent[1]).toMatchObject({ TransactItems: [{ Put: { ConditionExpression: 'attribute_not_exists(recordKey)' } }, {}, {}] })

    const memory = new InMemoryAgentRunUsageStore()
    expect(await memory.readLateUsageSequence('ws', 'member')).toBe(0)
    expect(await memory.recordBatch('ws', 'member', 'fresh', buckets.slice(2), fresh)).toBe('recorded')
    expect(await memory.readLateUsageSequence('ws', 'member')).toBe(0)
    expect(await memory.recordBatch('ws', 'member', 'late', buckets.slice(2), late)).toBe('recorded')
    expect(await memory.readLateUsageSequence('ws', 'member')).toBe(1)
    expect(await memory.recordBatch('ws', 'member', 'late', buckets.slice(2), late)).toBe('duplicate')
    expect(await memory.readLateUsageSequence('ws', 'member')).toBe(1)
    expect(await memory.readLateUsageSequence('ws', 'other')).toBe(0)
  })

  test('classifies usage as late when a check made before its request can end may pass its bucket', () => {
    const bucketStart = '2026-11-22T17:05:20Z'
    // A check at 17:20:30 is the first to pass the bucket. A request received a minute before it may still be
    // committing then, so its usage is late; one received earlier has ended before any check can pass the bucket.
    expect(workItemAgentCostCheckpointBound(new Date('2026-11-22T17:20:29.000Z')) > bucketStart).toBe(false)
    expect(workItemAgentCostCheckpointBound(new Date('2026-11-22T17:20:30.000Z')) > bucketStart).toBe(true)
    expect(WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS).toBe(60_000)
    expect(isLateForWorkItemAgentCostCheckpoints(bucketStart, new Date('2026-11-22T17:19:29.999Z'))).toBe(false)
    expect(isLateForWorkItemAgentCostCheckpoints(bucketStart, new Date('2026-11-22T17:19:30.000Z'))).toBe(true)
    // Without the slack, usage received at 17:19:30 would not be late although a check at 17:20:30 passes its bucket.
    expect(bucketStart < workItemAgentCostCheckpointBound(new Date('2026-11-22T17:19:30.000Z'))).toBe(false)
  })

  test('the DynamoDB store splits a late export into transactions of 98 buckets, each with its receipt and the late usage update', async () => {
    const start = Date.parse('2026-11-22T17:00:00.000Z')
    const many = groupAgentUsageBuckets(parseAgentTelemetryLogs(exportOf(
      Array.from({ length: 100 }, (_, index) => apiRequest(new Date(start + index * 10_000).toISOString())),
    ), now).events)
    expect(many).toHaveLength(100)
    const sent: unknown[] = []
    const client: AgentRunUsageDocumentClient = {
      /**
       * Records the command and answers with an empty response.
       *
       * @param command - Command the store sends.
       * @returns An empty response.
       */
      async send(command) {
        sent.push(command.input)
        return {}
      },
    }
    expect(await new DynamoDbAgentRunUsageStore(client, 'runs').recordBatch('ws', 'member', 'batch', many, now)).toBe('recorded')
    /**
     * Reads the items of a transaction the store sent.
     *
     * @param input - The transaction input.
     * @returns Its items, or an empty list when it has none.
     */
    const itemsOf = (input: unknown): unknown[] => {
      if (typeof input !== 'object' || input === null || !('TransactItems' in input) || !Array.isArray(input.TransactItems)) return []
      return input.TransactItems
    }
    expect(sent.map((input) => itemsOf(input).length)).toEqual([100, 4])
    expect(sent.every((input) => itemsOf(input).length <= 100)).toBe(true)
    expect(sent.map((input) => itemsOf(input)[0])).toMatchObject([
      { Put: { Item: { recordKey: 'batch#0' } } },
      { Put: { Item: { recordKey: 'batch#1' } } },
    ])
    // Slot 98 is the first bucket of chunk 1.
    const slot98 = `${many[98]?.bucketStart}#${hashAgentInstanceId('laptop')}#claude-sonnet-5-5`
    expect(JSON.stringify(itemsOf(sent[0]))).not.toContain(slot98)
    expect(itemsOf(sent[1])[1]).toMatchObject({ Update: { Key: { recordKey: slot98 } } })
    // Each chunk stores usage a checkpoint may have passed, so each carries the late usage update last.
    for (const input of sent) {
      expect(itemsOf(input).at(-1)).toMatchObject({ Update: { Key: { recordKey: '#late-usage-sequence' } } })
    }
  })

  test('the DynamoDB store reads the late usage sequence strongly, as 0 before any late usage, and fails closed on a corrupt row', async () => {
    let item: Record<string, unknown> | undefined
    const sent: unknown[] = []
    const client: AgentRunUsageDocumentClient = {
      /**
       * Records the command and answers with the current row.
       *
       * @param command - Command the store sends.
       * @returns The row as `Item`, or an empty response while there is no row.
       */
      async send(command) {
        sent.push(command.input)
        return item === undefined ? {} : { Item: item }
      },
    }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    expect(await store.readLateUsageSequence('ws', 'member')).toBe(0)
    expect(sent[0]).toEqual({
      TableName: 'runs',
      Key: { directoryTeamId: 'ws#agent-usage#member#member', recordKey: '#late-usage-sequence' },
      ConsistentRead: true,
    })
    const row = { entityType: 'agent-usage-late-sequence', workspaceId: 'ws', memberKey: 'member', lateUsageSequence: 3 }
    item = row
    expect(await store.readLateUsageSequence('ws', 'member')).toBe(3)
    for (const corrupt of [{ entityType: 'agent-usage' }, { workspaceId: 'other' }, { memberKey: 'other' }, { lateUsageSequence: -1 }, { lateUsageSequence: '3' }]) {
      item = { ...row, ...corrupt }
      await expect(store.readLateUsageSequence('ws', 'member')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }
    // The sequence row sorts before every bucket start, so no usage range read reaches it.
    expect('#late-usage-sequence' < formatUsageBucketStart(0)).toBe(true)
  })

  test('the DynamoDB store reports throttling and competing transactions as retryable, and passes other failures on', async () => {
    let failure: unknown
    const client: AgentRunUsageDocumentClient = {
      async send() {
        throw failure
      },
    }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    const unavailable = { category: 'temporarily_unavailable', status: 503 }
    failure = Object.assign(new Error('throttled'), { name: 'ThrottlingException' })
    await expect(store.recordBatch('ws', 'member', 'batch', buckets, now)).rejects.toMatchObject(unavailable)
    failure = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    await expect(store.recordBatch('ws', 'member', 'batch', buckets, now)).rejects.toMatchObject(unavailable)
    failure = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
    })
    await expect(store.recordBatch('ws', 'member', 'batch', buckets, now)).rejects.toMatchObject(unavailable)
    failure = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ValidationError' }],
    })
    await expect(store.recordBatch('ws', 'member', 'batch', buckets, now)).rejects.toBe(failure)
  })

  test('the DynamoDB store reads a member range and stops at the limit', async () => {
    const instanceIdHash = hashAgentInstanceId('laptop')
    const item = (bucketStart: string, instance = instanceIdHash) => ({
      directoryTeamId: 'ws#agent-usage#member#member',
      recordKey: `${bucketStart}#${instance}#m`,
      bucketStart, instanceIdHash: instance, model: 'm',
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, costMicroUsd: 5, requestCount: 1,
    })
    const queries: unknown[] = []
    const client: AgentRunUsageDocumentClient = {
      async send(command) {
        queries.push(command.input)
        return { Items: [item('2026-11-22T17:05:00Z'), item('2026-11-22T17:05:10Z')] }
      },
    }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    const page = await store.listMemberBuckets('ws', 'member', instanceIdHash, '2026-11-22T17:05:00Z', '2026-11-22T17:06:00Z', 1)
    expect(page).toMatchObject({ hasMore: true, buckets: [{ bucketStart: '2026-11-22T17:05:00Z', costMicroUsd: 5 }] })
    expect(queries[0]).toMatchObject({
      ExpressionAttributeValues: { ':partition': 'ws#agent-usage#member#member', ':from': '2026-11-22T17:05:00Z', ':until': '2026-11-22T17:06:00Z' },
    })
    expect(await store.listMemberBuckets('ws', 'member', instanceIdHash, '2026-11-22T17:05:00Z', '2026-11-22T17:05:00Z', 1)).toEqual({ buckets: [], hasMore: false })
  })

  test('the DynamoDB store skips other instances and reports a partial read when they fill the scan bound', async () => {
    const own = hashAgentInstanceId('laptop')
    const other = hashAgentInstanceId('desktop')
    const item = (second: number, instance: string) => {
      const bucketStart = `2026-11-22T17:${String(5 + Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}Z`
      return {
        directoryTeamId: 'ws#agent-usage#member#member',
        recordKey: `${bucketStart}#${instance}#m`,
        bucketStart, instanceIdHash: instance, model: 'm',
        inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costMicroUsd: 0, requestCount: 1,
      }
    }
    let items = [item(0, other), item(10, own), item(20, other)]
    const client: AgentRunUsageDocumentClient = { async send() { return { Items: items } } }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    expect(await store.listMemberBuckets('ws', 'member', own, '2026-11-22T17:05:00Z', undefined, 2)).toMatchObject({
      hasMore: false,
      buckets: [{ bucketStart: '2026-11-22T17:05:10Z', instanceIdHash: own }],
    })
    // With a limit of 1 the read passes over at most 5 rows; 6 rows of another instance stop it as partial.
    items = [0, 10, 20, 30, 40, 50].map((second) => item(second, other))
    expect(await store.listMemberBuckets('ws', 'member', own, '2026-11-22T17:05:00Z', undefined, 1)).toEqual({ buckets: [], hasMore: true })
  })

  test('the DynamoDB store reads the cost of a range page by page for one instance, querying a page only when asked', async () => {
    const own = hashAgentInstanceId('laptop')
    const other = hashAgentInstanceId('desktop')
    /**
     * Builds a stored usage row.
     *
     * @param bucketStart - Bucket start.
     * @param instance - Instance hash.
     * @param costMicroUsd - Estimated cost.
     * @returns The row.
     */
    const item = (bucketStart: string, instance: string, costMicroUsd: number) => ({
      directoryTeamId: 'ws#agent-usage#member#member',
      recordKey: `${bucketStart}#${instance}#m`,
      bucketStart, instanceIdHash: instance, model: 'm',
      inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costMicroUsd, requestCount: 1,
    })
    const partition = 'ws#agent-usage#member#member'
    const firstPageEnd = `2026-11-22T17:05:10Z#${other}#m`
    let pages: Array<Awaited<ReturnType<AgentRunUsageDocumentClient['send']>>> = [
      // The page ends in the bucket of 17:05:10, at a row of another instance, so only the cost of the
      // bucket before it is settled; the instance's row of 17:05:10 is read again by a read from there.
      {
        Items: [item('2026-11-22T17:05:00Z', own, 3), item('2026-11-22T17:05:00Z', other, 100), item('2026-11-22T17:05:10Z', own, 5), item('2026-11-22T17:05:10Z', other, 100)],
        LastEvaluatedKey: { directoryTeamId: partition, recordKey: firstPageEnd },
      },
      // A later page still counts; a bucket that starts at the end of the range does not.
      { Items: [item('2026-11-22T17:05:20Z', own, 4), item('2026-11-22T17:06:00Z', own, 1_000)] },
    ]
    const queries: unknown[] = []
    const client: AgentRunUsageDocumentClient = {
      /**
       * Records the query and answers with the page its start key names.
       *
       * @param command - Query the store sends.
       * @returns The first page, or the second when the query continues from the first.
       */
      async send(command) {
        queries.push(command.input)
        return ('ExclusiveStartKey' in command.input ? pages[1] : pages[0]) ?? {}
      },
    }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    const firstPage = { costMicroUsd: 8, resumeFrom: { bucketStart: '2026-11-22T17:05:10Z', costBeforeMicroUsd: 3, recordKey: firstPageEnd } }
    expect(await collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', '2026-11-22T17:06:00Z')))
      .toEqual([firstPage, { costMicroUsd: 4 }])
    expect(queries).toHaveLength(2)
    expect(queries[0]).toMatchObject({
      ExpressionAttributeValues: { ':partition': partition, ':from': '2026-11-22T17:05:00Z', ':until': '2026-11-22T17:06:00Z' },
      // The buckets before a page's last one can be kept as read and never read again, so the page is read strongly.
      ConsistentRead: true,
    })
    expect(queries[1]).toMatchObject({ ConsistentRead: true })
    expect(queries[0]).not.toHaveProperty('Limit')
    expect(queries[0]).not.toHaveProperty('ExclusiveStartKey')
    expect(queries[1]).toMatchObject({ ExclusiveStartKey: { directoryTeamId: partition, recordKey: firstPageEnd } })
    // A caller that stops after the first page sends no second query.
    for await (const page of store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', '2026-11-22T17:06:00Z')) {
      expect(page).toEqual(firstPage)
      break
    }
    expect(queries).toHaveLength(3)
    // A read that continues an earlier one at a bucket start, with no start key, reads the rows of that
    // bucket again, strongly.
    pages = [{ Items: [item('2026-11-22T17:05:10Z', own, 5), item('2026-11-22T17:05:10Z', other, 100), item('2026-11-22T17:05:20Z', own, 4)] }]
    expect(await collectPages(store.readMemberCostPages('ws', 'member', own, firstPage.resumeFrom.bucketStart, '2026-11-22T17:06:00Z')))
      .toEqual([{ costMicroUsd: 9 }])
    expect(queries).toHaveLength(4)
    expect(queries[3]).toMatchObject({
      ExpressionAttributeValues: { ':partition': partition, ':from': '2026-11-22T17:05:10Z', ':until': '2026-11-22T17:06:00Z' },
      ConsistentRead: true,
    })
    expect(queries[3]).not.toHaveProperty('ExclusiveStartKey')
    // A read that continues after the sort key the earlier one stopped at starts inside that bucket, so
    // the rows up to that key are not read again.
    // The fake answers a query that carries a start key with the second page.
    pages = [{}, { Items: [item('2026-11-22T17:05:20Z', own, 4)] }]
    expect(await collectPages(store.readMemberCostPages('ws', 'member', own, firstPage.resumeFrom.bucketStart, '2026-11-22T17:06:00Z', firstPageEnd)))
      .toEqual([{ costMicroUsd: 4 }])
    expect(queries).toHaveLength(5)
    expect(queries[4]).toMatchObject({
      ExpressionAttributeValues: { ':partition': partition, ':from': '2026-11-22T17:05:10Z', ':until': '2026-11-22T17:06:00Z' },
      ExclusiveStartKey: { directoryTeamId: partition, recordKey: firstPageEnd },
      ConsistentRead: true,
    })
    // A page that holds only rows of one bucket, or only rows of other instances, settles none of its cost
    // before that bucket; its own last key still carries the rows read.
    pages = [{ Items: [item('2026-11-22T17:05:10Z', own, 5), item('2026-11-22T17:05:10Z', other, 100)], LastEvaluatedKey: { directoryTeamId: partition, recordKey: firstPageEnd } }]
    for await (const page of store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:10Z', '2026-11-22T17:06:00Z')) {
      expect(page).toEqual({ costMicroUsd: 5, resumeFrom: { bucketStart: '2026-11-22T17:05:10Z', costBeforeMicroUsd: 0, recordKey: firstPageEnd } })
      break
    }
    pages = [{ Items: [item('2026-11-22T17:05:00Z', other, 100), item('2026-11-22T17:05:10Z', other, 100)], LastEvaluatedKey: { directoryTeamId: partition, recordKey: firstPageEnd } }]
    for await (const page of store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', '2026-11-22T17:06:00Z')) {
      expect(page).toEqual({ costMicroUsd: 0, resumeFrom: { bucketStart: '2026-11-22T17:05:10Z', costBeforeMicroUsd: 0, recordKey: firstPageEnd } })
      break
    }
    // An empty range reads nothing.
    const sent = queries.length
    expect(await collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', '2026-11-22T17:05:00Z'))).toEqual([])
    expect(queries).toHaveLength(sent)
    // A page that ends on a key of another partition, without a sort key, on a key without a bucket
    // start, or on a bucket start off the bucket boundary, cannot be read on from: a check would save
    // that start as its progress, which the reader of the progress row rejects (ADR 0149).
    for (const LastEvaluatedKey of [
      { directoryTeamId: 'ws#agent-usage#member#other', recordKey: firstPageEnd },
      { directoryTeamId: partition },
      { directoryTeamId: partition, recordKey: 'no-bucket' },
      { directoryTeamId: partition, recordKey: `#${other}#m` },
      { directoryTeamId: partition, recordKey: `2026-11-22T17:05:05Z#${other}#m` },
      { directoryTeamId: partition, recordKey: `2026-11-22T17:05:10.000Z#${other}#m` },
    ]) {
      pages = [{ Items: [], LastEvaluatedKey }]
      await expect(collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', undefined)))
        .rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }
    // A row of the instance whose own bucket start is off the boundary is not counted either: the next
    // read would resume from a bucket start the progress row cannot hold.
    pages = [{ Items: [item('2026-11-22T17:05:05Z', own, 5)] }]
    await expect(collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', undefined)))
      .rejects.toMatchObject({ category: 'temporarily_unavailable' })
  })

  test('the DynamoDB store reports a cost read that may pass on retry as retryable, and passes other failures on', async () => {
    let failure: unknown
    const client: AgentRunUsageDocumentClient = {
      /**
       * Fails every request with the failure the test set.
       *
       * @returns Never; always rejects.
       */
      async send() {
        throw failure
      },
    }
    const store = new DynamoDbAgentRunUsageStore(client, 'runs')
    const own = hashAgentInstanceId('laptop')
    failure = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' })
    await expect(collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', undefined)))
      .rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    failure = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    await expect(collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', undefined)))
      .rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    failure = Object.assign(new Error('bad request'), { name: 'ValidationException' })
    await expect(collectPages(store.readMemberCostPages('ws', 'member', own, '2026-11-22T17:05:00Z', undefined))).rejects.toBe(failure)
  })

  test('the in-memory store reads the cost of the whole range for one instance in one page, unlike a bounded read', async () => {
    const store = new InMemoryAgentRunUsageStore()
    const laptop = hashAgentInstanceId('laptop')
    const others = groupAgentUsageBuckets(parseAgentTelemetryLogs(exportOf([apiRequest('2026-11-22T17:05:01Z')], 'desktop'), now).events)
    expect(await store.recordBatch('ws', 'member', 'own', buckets)).toBe('recorded')
    expect(await store.recordBatch('ws', 'member', 'others', others)).toBe('recorded')
    const perBucket = buckets[0]?.costMicroUsd ?? 0
    expect(perBucket).toBeGreaterThan(0)
    // A bounded read of one bucket stops early; the sum still counts all three.
    expect((await store.listMemberBuckets('ws', 'member', laptop, '2026-11-22T17:05:00Z', undefined, 1)).hasMore).toBe(true)
    expect(await collectPages(store.readMemberCostPages('ws', 'member', laptop, '2026-11-22T17:05:00Z', undefined)))
      .toEqual([{ costMicroUsd: 3 * perBucket }])
    expect(await collectPages(store.readMemberCostPages('ws', 'member', laptop, '2026-11-22T17:05:00Z', '2026-11-22T17:05:20Z')))
      .toEqual([{ costMicroUsd: 2 * perBucket }])
    // A read that continues from a later bucket counts only the rows from it.
    expect(await collectPages(store.readMemberCostPages('ws', 'member', laptop, '2026-11-22T17:05:10Z', undefined)))
      .toEqual([{ costMicroUsd: 2 * perBucket }])
    // A read that continues after a sort key inside that bucket leaves that row out too.
    const continued = buckets[0] === undefined ? undefined : agentUsageRecordKey({ ...buckets[0], bucketStart: '2026-11-22T17:05:10Z' })
    expect(await collectPages(store.readMemberCostPages('ws', 'member', laptop, '2026-11-22T17:05:10Z', undefined, continued)))
      .toEqual([{ costMicroUsd: perBucket }])
    expect(await collectPages(store.readMemberCostPages('ws', 'other', laptop, '2026-11-22T17:05:00Z', undefined)))
      .toEqual([{ costMicroUsd: 0 }])
    expect(await collectPages(store.readMemberCostPages('ws', 'member', laptop, '2026-11-22T17:05:00Z', '2026-11-22T17:05:00Z'))).toEqual([])
  })

  test('the in-memory store continues after a sort key in the UTF-8 byte order DynamoDB resumes by', async () => {
    const store = new InMemoryAgentRunUsageStore()
    const laptop = hashAgentInstanceId('laptop')
    /**
     * Builds a bucket of one model in the one bucket the test uses.
     *
     * @param model - Model ID of the row.
     * @param costMicroUsd - Estimated cost of the row.
     * @returns The bucket.
     */
    const bucket = (model: string, costMicroUsd: number) => ({
      bucketStart: '2026-11-22T17:05:00Z',
      instanceIdHash: laptop,
      model,
      inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costMicroUsd, requestCount: 1, durationMs: 0,
    })
    // A model name outside the basic multilingual plane sorts after one in the private use area by UTF-8
    // bytes, and before it by the UTF-16 code units JavaScript compares strings with.
    const privateUse = bucket('m\uE000', 100)
    const astral = bucket('m\u{10000}', 7)
    expect(await store.recordBatch('ws', 'member', 'both', [privateUse, astral], now)).toBe('recorded')
    expect(astral.model < privateUse.model).toBe(true)
    // A read that continues after the private use row still counts the row DynamoDB serves after it.
    expect(await collectPages(store.readMemberCostPages(
      'ws', 'member', laptop, '2026-11-22T17:05:00Z', undefined, agentUsageRecordKey(privateUse),
    ))).toEqual([{ costMicroUsd: 7 }])
    expect(await collectPages(store.readMemberCostPages(
      'ws', 'member', laptop, '2026-11-22T17:05:00Z', undefined, agentUsageRecordKey(astral),
    ))).toEqual([{ costMicroUsd: 0 }])
  })
})

describe('period usage summary', () => {
  /**
   * Builds a usage summary with input tokens only.
   *
   * @param inputTokens - Input tokens.
   * @returns Usage with the cost included.
   */
  const usage = (inputTokens: number) => ({
    inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, requestCount: 1,
    estimatedCostMicroUsd: inputTokens, models: ['m'], aiDurationMs: 0, byModel: [], hasMore: false,
  })

  test('ranks Projects and Work Items by tokens and keeps only the top Work Items', () => {
    const summary = summarizeFactoryUsage([
      { workItemId: 'a', title: 'A', projectId: 'p1', usage: usage(100) },
      { workItemId: 'a', title: 'A', projectId: 'p1', usage: usage(50) },
      { workItemId: 'b', title: 'B', usage: usage(400) },
      { workItemId: 'c', title: 'C', projectId: 'p1', usage: usage(10) },
    ], 2, true)
    expect(summary?.total).toMatchObject({ inputTokens: 560, estimatedCostMicroUsd: 560, requestCount: 4 })
    expect(summary?.projects.map((project) => [project.projectId, project.usage.inputTokens])).toEqual([[undefined, 400], ['p1', 160]])
    expect(summary?.workItems.map((workItem) => [workItem.workItemId, workItem.usage.inputTokens])).toEqual([['b', 400], ['a', 150]])
    expect(summary?.runsHasMore).toBe(true)
    expect(summarizeFactoryUsage([], 2, false)).toBeUndefined()
  })
})
