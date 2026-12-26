import { describe, expect, test } from 'bun:test'
import {
  DynamoDbAgentRunStore,
  type AgentRunDocumentClient,
} from './adapter-out/dynamodb/agent-run-store'
import {
  DynamoDbAgentRunUsageStore,
  type AgentRunUsageDocumentClient,
} from './adapter-out/dynamodb/agent-run-usage-store'
import { createActiveAgentRun, readStartAgentRunRequest } from './domain/agent-run'
import { formatUsageBucketStart } from './domain/agent-run-usage'

const now = new Date('2026-12-15T00:00:00.000Z')
const runId = 'run_00000000-0000-4000-8000-000000000001'

/** Response of one read, as both stores declare their document client. */
type StoredResponse = Awaited<ReturnType<AgentRunDocumentClient['send']>>

/**
 * Builds the stored row of an active run, as the Work Item index and the base table hold it.
 *
 * @returns The run's item.
 */
function runItem(): Record<string, unknown> {
  const builder = new DynamoDbAgentRunStore({
    send: async () => {
      throw new Error('The fixture builder does not send commands.')
    },
  }, 'AgentRuns')
  const item = builder.createStartItems(createActiveAgentRun({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'task-1',
    workItemGeneration: { createdAt: '2026-06-08T00:00:00.000Z' },
    assigneeUserId: 'member-1',
    start: readStartAgentRunRequest({
      expectedRevision: 3,
      workflowStatusId: 'in-progress',
      runtime: 'claude-code',
      agentName: 'Claude Code',
      instanceId: 'laptop-1',
    }),
    credentialId: 'key-1',
    startRevision: 4,
    leaseMinutes: 30,
    now,
    runId,
  }))[0]?.Put?.Item
  if (!item) throw new Error('The start items need a run put.')
  return item
}

/**
 * Builds clients whose reads answer the queued responses and then wait for the caller's deadline, like
 * a DynamoDB request the SDK gives up while it is in flight. A read sent without a deadline fails
 * instead of waiting, so a store that stops passing the signal on cannot pass these tests.
 *
 * @param responses - Responses answered in order before the reads start to wait.
 * @returns The deadlines the reads carried and a client of each store, backed by the same reads.
 */
function createStoppedReads(responses: StoredResponse[] = []) {
  const signals: Array<AbortSignal | undefined> = []
  /**
   * Answers one read, or waits for its deadline and reports the stop the way the SDK does.
   *
   * @param _command - Command the store sends, which these tests do not inspect.
   * @param options - Request options of the store, which must carry the caller's deadline.
   * @returns The next queued response.
   * @throws When the read carried no deadline, and the SDK's own abort error once the deadline fires.
   */
  const send = async (_command: unknown, options?: { abortSignal?: AbortSignal }): Promise<StoredResponse> => {
    const signal = options?.abortSignal
    signals.push(signal)
    if (signal === undefined) throw new Error('The read was sent without the deadline of its caller.')
    const next = responses.shift()
    if (next !== undefined) return next
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    // The SDK reports a request it gave up with an abort error of its own, which carries neither the
    // deadline's reason nor a name the store's transient check knows.
    throw Object.assign(new Error('Request aborted'), { name: 'AbortError' })
  }
  const runs: AgentRunDocumentClient = { send }
  const usage: AgentRunUsageDocumentClient = { send }
  return {
    signals,
    /**
     * Builds the Agent Run store over these reads.
     *
     * @returns The store.
     */
    runStore: () => new DynamoDbAgentRunStore(runs, 'AgentRuns'),
    /**
     * Builds the Agent Run usage store over these reads.
     *
     * @returns The store.
     */
    usageStore: () => new DynamoDbAgentRunUsageStore(usage, 'AgentRuns'),
  }
}

/** Stores and recorded deadlines of {@link createStoppedReads}. */
type StoppedReads = ReturnType<typeof createStoppedReads>

/**
 * Checks that a read the caller's deadline stopped reports the deadline's own reason, so the Work Item
 * AI cost check tells a stop from a failure of the read itself by identity (ADR 0149).
 *
 * @param read - Sends the read with the deadline's signal.
 * @param responses - Responses answered before the read waits for the deadline.
 * @returns How many reads were sent, which tells how far the call got before it waited.
 */
async function expectStoppedByDeadline(
  read: (reads: StoppedReads, signal: AbortSignal) => Promise<unknown>,
  responses: StoredResponse[] = [],
): Promise<number> {
  const reads = createStoppedReads(responses)
  const controller = new AbortController()
  const pending = read(reads, controller.signal)
  controller.abort()
  // The deadline's reason itself, never a retryable storage failure and never the SDK's abort error.
  await expect(pending).rejects.toBe(controller.signal.reason)
  expect(reads.signals.every((signal) => signal === controller.signal)).toBe(true)
  return reads.signals.length
}

describe('Agent Run reads under a cost check deadline (ADR 0149)', () => {
  test('reports every read of the Agent Run store that its deadline stopped as the deadline\'s own reason', async () => {
    expect(await expectStoppedByDeadline(async (reads, signal) =>
      await reads.runStore().getRun('workspace-1', 'core', runId, signal))).toBe(1)
    expect(await expectStoppedByDeadline(async (reads, signal) =>
      await reads.runStore().getLatestRunId('workspace-1', 'core', 'task-1', signal))).toBe(1)
    expect(await expectStoppedByDeadline(async (reads, signal) =>
      await reads.runStore().getWorkItemCostLimit('workspace-1', 'core', 'task-1', signal))).toBe(1)
    expect(await expectStoppedByDeadline(async (reads, signal) =>
      await reads.runStore().getWorkItemCostReadProgress('workspace-1', 'core', 'task-1', signal))).toBe(1)
    // The index query of a history page is the first read of a listing.
    expect(await expectStoppedByDeadline(async (reads, signal) =>
      await reads.runStore().listWorkItemRuns('workspace-1', 'core', 'task-1', undefined, 20, signal))).toBe(1)
    // The batch read that re-reads the page's runs strongly follows the index query, so a listing the
    // deadline stops there has sent two reads.
    expect(await expectStoppedByDeadline(
      async (reads, signal) => await reads.runStore().listWorkItemRuns('workspace-1', 'core', 'task-1', undefined, 20, signal),
      [{ Items: [runItem()] }],
    )).toBe(2)
  })

  test('reports every read of the usage store that its deadline stopped as the deadline\'s own reason', async () => {
    expect(await expectStoppedByDeadline(async (reads, signal) =>
      await reads.usageStore().readLateUsageSequence('workspace-1', 'member-1', signal))).toBe(1)
    expect(await expectStoppedByDeadline(async (reads, signal) => {
      const pages = reads.usageStore().readMemberCostPages(
        'workspace-1', 'member-1', 'instance-hash', formatUsageBucketStart(now.getTime()), undefined, undefined, signal,
      )
      for await (const page of pages) return page
      return undefined
    })).toBe(1)
  })
})
