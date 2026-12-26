import { afterEach, describe, expect, test } from 'bun:test'
import { AGENT_RUN_USAGE_MAX_BUCKETS_PER_RUN, classifyFactoryBoardItem, type AgentContext, type AgentRunReportKind, type EnterpriseRoleAssignment, type TeamAgentRunBoardResponse, type TeamAgentRunHistoryResponse, type TeamFactoryAnalyticsResponse } from '@mukuroji/contracts'
import { createApiTestHarness } from './test-support/api-test-harness'
import { createCanonicalPublicAgentTelemetryService } from './routes/public-agent-telemetry-service'
import { createCanonicalPublicAgentRunService, createCanonicalPublicWorkItemService } from './api-router'
import {
  AgentRunError,
  InMemoryAgentRunStore,
  InMemoryAgentRunUsageStore,
  InMemoryAgentTelemetryAnalyticsSink,
  InMemoryTransactionCanceledError,
  calculateLeaseExpiry,
  createActiveAgentRun,
  createAgentRunCommitConflictError,
  createAgentRunIntegrityError,
  createAgentRunNotActiveError,
  createDefaultAgentSettings,
  createDefaultWorkspaceAgentDefaults,
  AGENT_USAGE_BUCKET_SECONDS,
  agentUsageRunBucketRange,
  finishAgentRun,
  fitsWorkItemAgentCostCheckpointRecordKey,
  formatUsageBucketStart,
  hashAgentInstanceId,
  isSameWorkItemGeneration,
  readReportAgentRunRequest,
  readStartAgentRunRequest,
  workItemAgentCostCheckpointBound,
  workItemAgentCostRunBucketRange,
  type AgentRunTransactItem,
  type StoredAgentRun,
  type WorkItemAgentCostWriteResult,
  type WorkItemGeneration,
} from '../modules/agent-runs'
import { createAgentRunFenceConflictError } from '../modules/work-items/adapter-out/dynamodb/work-item-client'
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import {
  agentUsagePartition,
  agentUsageRecordKey,
  compareAgentUsageRecordKeys,
  DynamoDbAgentRunUsageStore,
  type AgentRunUsageDocumentClient,
} from '../modules/agent-runs/adapter-out/dynamodb/agent-run-usage-store'
import { CognitoServiceError } from '../modules/authentication'
import { ProjectDataError } from '../modules/directory'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { createAuditEventId, createMutationAuditContext } from '../modules/audit/audit'
import {
  AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM,
  createAgentRunAuditPut,
  createAgentRunDeletionFences,
} from './shared/agent-run-access'
import { resolveDeveloperCredentialPrincipal } from './shared/developer-platform-access'
import {
  checkWorkItemAgentCostLimitAfterReport,
  enforceWorkItemAgentCostLimit,
  fitCostLimitedWorkItemIds,
  listCostLimitedWorkItemIdsForAgents,
  markWorkItemAgentCostLimitWhenReached,
  rotateOwingMarksOfCostLimitedListing,
  WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES,
  WORK_ITEM_AGENT_COST_MAX_RUNS,
  WORK_ITEM_COST_LIMITED_LIST_MAX_IDS,
  WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS,
} from './shared/agent-run-cost-limit'
import type { AuthenticatedDeveloperCredential } from '../modules/developer-platform/application/ports'
import {
  CollaborationError,
  deriveAuditedCommentId,
  type CollaborationClient,
} from '../modules/collaboration/collaboration'

const {
  app,
  configureFakeProjectClients,
  createCollaborationStub,
  createTeamIssuesFake,
  getTestAppDependencies,
  resetTestApp,
  runWithTestAppDependencies,
  setTestAppDependencies,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

const workspaceId = 'user#demo@example.com'

/** `createdAt` of the Work Item the fake Project clients return. */
const workItemCreatedAt = '2026-06-08T00:00:00.000Z'

/**
 * Creation generation of the Work Item the fake Project clients return, which the AI cost limit (ADR
 * 0149) uses to tell one creation under a reusable Work Item ID from the next. The fake Work Item has
 * no key, as a Work Item created before keys existed has none, so the generation is its creation time
 * alone; a test that needs two creations at one instant gives the fake a key through `detailKeys`.
 * Runs count by the generation they recorded rather than by when they started, so a seeded run belongs
 * here whether it started before or after this time.
 */
const workItemGeneration: WorkItemGeneration = { createdAt: workItemCreatedAt }

/**
 * Generation of a Work Item that held the same ID before it was deleted, so a mark saved under it
 * belongs to a Work Item nobody can read any more (ADR 0149).
 */
const predecessorWorkItemGeneration: WorkItemGeneration = { createdAt: '2026-06-01T00:00:00.000Z' }
const credential: AuthenticatedDeveloperCredential = {
  kind: 'api-key',
  workspaceId,
  credentialId: 'agent-key',
  subjectUserId: 'demo@example.com',
  scopes: ['work-items:read', 'work-items:write'],
}

/**
 * Checks that a value is a plain record, so a transaction item can be read without assertions.
 *
 * @param value - Value to check.
 * @returns True for a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Creates an active run held by another instance of the same member.
 *
 * @param workItemId - Claimed Work Item.
 * @param instanceId - Raw instance ID of the holder.
 * @returns Stored run.
 */
function createHeldRun(workItemId: string, instanceId = 'other-laptop'): StoredAgentRun {
  return createActiveAgentRun({
    directoryId: workspaceId,
    teamId: 'core-team',
    workItemId,
    workItemGeneration,
    assigneeUserId: 'demo@example.com',
    start: readStartAgentRunRequest({
      expectedRevision: 1,
      workflowStatusId: 'in-progress',
      runtime: 'codex',
      agentName: 'Codex',
      instanceId,
    }),
    credentialId: 'agent-key',
    startRevision: 2,
    leaseMinutes: 30,
    // Started a minute ago, so a heartbeat in the same millisecond cannot look like an older renewal.
    now: new Date(Date.now() - 60_000),
  })
}

/**
 * Configures fakes for an unstarted Work Item assigned to the credential owner and an in-memory
 * store that commits Agent Run items when the Work Item update commits.
 *
 * @param overrides - Detail fake options.
 * @returns The store, the Agent Run items observed by updates, and the creation generation each update
 * fenced along with the Work Item's revision.
 */
function configureUnstartedAssignedWorkItem(overrides: {
  /** Assignee returned by the detail fake. */
  assigneeUserId?: string
  /** Status category returned by the detail fake. */
  statusCategory?: 'unstarted' | 'started'
  /** Team role of the caller. */
  role?: 'member' | 'manager' | 'viewer'
  /** Workspace role of the caller. */
  workspaceRole?: 'member' | 'admin' | 'guest'
  /** Runs just before the fenced update applies its Agent Run items, to simulate a concurrent write. */
  beforeCommit?: () => void
} = {}) {
  const store = new InMemoryAgentRunStore()
  const observed: unknown[][] = []
  const fencedGenerations: Array<WorkItemGeneration | undefined> = []
  // The fake reads these options on every call, so a test can change the Work Item mid-request.
  const projectOptions: NonNullable<Parameters<typeof configureFakeProjectClients>[1]> = {
    directoryId: workspaceId,
    role: overrides.role ?? 'member',
    workspaceRole: overrides.workspaceRole ?? 'member',
    detailAssigneeUserId: overrides.assigneeUserId ?? 'demo@example.com',
    detailWorkflowStatusId: overrides.statusCategory === 'started' ? 'in-progress' : 'todo',
    detailStatusCategory: overrides.statusCategory ?? 'unstarted',
    issueUpdateHook(input) {
      const items = input.agentRunTransactItems ?? []
      observed.push(items)
      fencedGenerations.push(input.expectedGeneration)
      overrides.beforeCommit?.()
      // The canonical row's condition carries the generation the update fences, so an update that fences
      // one creation under this ID is rejected once the Work Item is another one (ADR 0149).
      const current: WorkItemGeneration = {
        createdAt: workItemCreatedAt,
        ...(projectOptions.detailKeys?.[input.issueId] === undefined
          ? {}
          : { key: projectOptions.detailKeys[input.issueId] }),
      }
      if (input.expectedGeneration !== undefined && !isSameWorkItemGeneration(input.expectedGeneration, current)) {
        throw createAgentRunFenceConflictError()
      }
      try {
        store.applyTransactItems(items)
      } catch (error) {
        if (error instanceof InMemoryTransactionCanceledError) throw createAgentRunFenceConflictError()
        throw error
      }
    },
  }
  configureFakeProjectClients(true, projectOptions)
  setTestAppDependencies({ agentRuns: store })
  return { store, observed, fencedGenerations, projectOptions }
}

describe('public Agent Run service', () => {
  test('starts a run after a finished run that started on a clock ahead of this one', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const ahead = new Date(Date.now() + 60_000).toISOString()
    const earlier = finishAgentRun({ ...createHeldRun('task-1', 'laptop-1'), startedAt: ahead }, 'paused', 'agent', new Date())
    store.seed(earlier)
    const service = createCanonicalPublicAgentRunService()
    const started = await runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-2' }),
      { requestId: 'start-after-ahead', idempotencyKey: 'start-after-ahead' },
      { credentialId: 'agent-key', idempotencyKey: 'start-after-ahead', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // The new run sorts first in the history, which agrees with the latest-run record.
    expect(Date.parse(started.run.startedAt)).toBeGreaterThan(Date.parse(ahead))
    expect(Date.parse(started.run.lastHeartbeatAt)).toBeLessThanOrEqual(Date.now())
    const history = await store.listWorkItemRuns(workspaceId, 'core-team', 'task-1', undefined, 1)
    expect(history.runs.map((run) => run.runId)).toEqual([started.run.runId])
    expect(await store.getLatestRunId(workspaceId, 'core-team', 'task-1')).toBe(started.run.runId)
  })

  test('starts a run atomically with the started transition and fences other instances', async () => {
    const { store, observed } = configureUnstartedAssignedWorkItem()
    const receipts: unknown[] = []
    setTestAppDependencies({
      transactions: {
        /**
         * Records the receipt request and returns a receipt write for the transaction.
         *
         * @param input - Receipt to write.
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite(input) {
          receipts.push(input.response)
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const analytics = new InMemoryAgentTelemetryAnalyticsSink()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentTelemetryAnalytics: analytics, agentRunUsage: usage })
    const service = createCanonicalPublicAgentRunService()
    const started = await runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop-1' }),
      { requestId: 'start-1', idempotencyKey: 'start-key-1' },
      { credentialId: 'agent-key', idempotencyKey: 'start-key-1', requestFingerprint: 'fp', reservationId: 'reservation-1' },
    ))
    expect(started.run).toMatchObject({
      teamId: 'core-team', workItemId: 'task-1', assigneeUserId: 'demo@example.com', runtime: 'claude-code',
      state: 'active', startRevision: 2, leaseMinutes: 30, stalled: false, reportCount: 0,
    })
    expect(started.run.runId).toMatch(/^run_/u)
    expect(started.workItem).toMatchObject({ id: 'task-1' })
    expect(observed[0]?.length).toBeGreaterThanOrEqual(2)
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)?.runId).toBe(started.run.runId)
    // The analytics store gets the start snapshot under a member pseudonym, and the daily export a note.
    expect(analytics.runs).toEqual([expect.objectContaining({
      run_id: started.run.runId, record_kind: 'started', team_id: 'core-team', work_item_id: 'task-1',
      runtime: 'claude-code', size_band: expect.any(String), member_key: expect.stringMatching(/^[0-9a-f]{32}$/u),
    })])
    expect(JSON.stringify(analytics.runs)).not.toContain('demo@example.com')
    expect([...usage.analyticsWatches.values()].flat()).toEqual([{ directoryId: workspaceId, teamId: 'core-team', runId: started.run.runId }])
    // A replay must return the 201 start response, not the bare Work Item.
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ status: 201, body: { run: started.run, workItem: { id: 'task-1', revision: 2, origin: { kind: 'member' } } } })

    const other = await runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-2' }),
      { requestId: 'start-2', idempotencyKey: 'start-key-2' },
      { credentialId: 'agent-key', idempotencyKey: 'start-key-2', requestFingerprint: 'fp2', reservationId: 'reservation-2' },
    )).catch((error: unknown) => error)
    expect(other).toMatchObject({ category: 'conflict', reason: 'agent_run_conflict' })
    expect(other instanceof Error ? other.message : '').toContain('Claude Code (claude-code)')
  })

  test('starts only the Work Item created at the time the agent was handed (ADR 0147)', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const { issue } = await runWithTestAppDependencies(() => getTestAppDependencies().workItems.teamIssues.getTeamIssueDetail(
      workspaceId, 'core-team', 'task-1', { consistentIssueRead: true, includeEvents: false },
    ))
    const service = createCanonicalPublicAgentRunService()
    const start = (expectedCreatedAt: string, expectedKey: string | null, key: string) => runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop-1',
        expectedCreatedAt, expectedKey,
      }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: key, reservationId: key },
    ))
    const handedKey = issue.key ?? null
    // Another Work Item created again under this ID since the hand-off is not started: one created at
    // another time, and one created at the same time, told apart by its key, which is never reused.
    for (const [createdAt, workItemKey] of [['2020-01-01T00:00:00.000Z', handedKey], [issue.createdAt, 'CORE-999']] as const) {
      const other = await start(createdAt, workItemKey, `start-${createdAt}-${workItemKey}`).catch((error: unknown) => error)
      expect(other).toMatchObject({ status: 409, code: 'WorkItemRevisionConflict' })
      expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
    }

    const started = await start(issue.createdAt, handedKey, 'start-handed')
    expect(started.run).toMatchObject({ workItemId: 'task-1', state: 'active' })
  })

  test('refuses a start body whose expected generation is malformed or given in half', () => {
    const body = { expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop-1' }
    for (const expectedCreatedAt of ['2026-12-21', '2026-12-21T00:00:00+09:00', 1, '']) {
      expect(() => readStartAgentRunRequest({ ...body, expectedCreatedAt, expectedKey: null })).toThrow('expectedCreatedAt')
    }
    expect(() => readStartAgentRunRequest({ ...body, expectedCreatedAt: '2026-12-21T00:00:00.000Z', expectedKey: '' })).toThrow('expectedKey')
    // A Work Item without a key is named by null, never by leaving the key out.
    expect(() => readStartAgentRunRequest({ ...body, expectedCreatedAt: '2026-12-21T00:00:00.000Z' })).toThrow('together')
    expect(() => readStartAgentRunRequest({ ...body, expectedKey: null })).toThrow('together')
    expect(readStartAgentRunRequest({ ...body, expectedCreatedAt: '2026-12-21T00:00:00.000Z', expectedKey: null }))
      .toMatchObject({ expectedCreatedAt: '2026-12-21T00:00:00.000Z', expectedKey: null })
  })

  test('returns a start whose analytics write does not answer within the deadline', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    /** Analytics sink whose run writes never finish, like a Firehose endpoint that stops answering. */
    class StalledAnalyticsSink extends InMemoryAgentTelemetryAnalyticsSink {
      /**
       * Never resolves.
       *
       * @returns A promise that stays pending.
       */
      override putRuns(): Promise<void> {
        return new Promise<void>(() => undefined)
      }
    }
    setTestAppDependencies({
      agentTelemetryAnalytics: new StalledAnalyticsSink(),
      agentRunUsage: new InMemoryAgentRunUsageStore(),
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    const startedAt = Date.now()
    const started = await runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop-1' }),
      { requestId: 'start-stalled', idempotencyKey: 'start-stalled' },
      { credentialId: 'agent-key', idempotencyKey: 'start-stalled', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // The start returns after the analytics deadline, well before the 20-second function timeout.
    expect(Date.now() - startedAt).toBeLessThan(8_000)
    expect(started.run.state).toBe('active')
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)?.runId).toBe(started.run.runId)
  }, 15_000)

  test('rejects starts by another member, from a started status, or into a non-started status', async () => {
    const service = createCanonicalPublicAgentRunService()
    /**
     * Starts a run on the fixture task.
     *
     * @param workflowStatusId - Target workflow status.
     * @returns The start response.
     */
    const start = (workflowStatusId = 'in-progress') => runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId, runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop-1' }),
      { requestId: 'start', idempotencyKey: 'start-key' },
      { credentialId: 'agent-key', idempotencyKey: 'start-key', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    configureUnstartedAssignedWorkItem({ assigneeUserId: 'sato@example.com' })
    await expect(start()).rejects.toMatchObject({ category: 'forbidden', reason: 'agent_run_forbidden' })
    resetTestApp()
    configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    await expect(start()).rejects.toMatchObject({ reason: 'invalid_transition' })
    resetTestApp()
    const { store } = configureUnstartedAssignedWorkItem()
    await expect(start('todo')).rejects.toMatchObject({ reason: 'invalid_transition' })
    expect(store.state.runs.size).toBe(0)
  })

  test('fences a public update: another instance conflicts and the holder extends its lease', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const workItems = createCanonicalPublicWorkItemService()
    /**
     * Renames the fixture task with an Agent Run fence.
     *
     * @param fence - Fence the agent sends.
     * @returns The updated Work Item.
     */
    const update = (fence: { agentRunId?: string, instanceIdHash: string }) => runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: `update-${fence.instanceIdHash.slice(0, 6)}` }, undefined, fence,
    ))
    await expect(update({ instanceIdHash: hashAgentInstanceId('laptop-1') }))
      .rejects.toMatchObject({ reason: 'agent_run_conflict' })
    await expect(update({ agentRunId: held.runId, instanceIdHash: hashAgentInstanceId('laptop-1') }))
      .rejects.toMatchObject({ reason: 'agent_run_not_active' })
    const before = (await store.getRun(workspaceId, 'core-team', held.runId))?.lastHeartbeatAt ?? ''
    await new Promise((resolve) => setTimeout(resolve, 5))
    await update({ agentRunId: held.runId, instanceIdHash: held.instanceIdHash })
    const after = (await store.getRun(workspaceId, 'core-team', held.runId))?.lastHeartbeatAt ?? ''
    expect(after > before).toBe(true)
  })

  test('lets an agent only mark acceptance criteria met or unmet while people may edit them', async () => {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const criteria = [
      { id: 'a'.repeat(32), text: 'Tests pass', satisfied: false },
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: false },
    ]
    projectOptions.detailAcceptanceCriteria = criteria
    // Opting in makes each update raise the stored revision, so stale writes are real conflicts.
    projectOptions.detailRevisions = {}
    const written: unknown[] = []
    projectOptions.issueUpdateHook = (input) => {
      written.push(input.acceptanceCriteria)
    }
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    const workItems = createCanonicalPublicWorkItemService()
    /**
     * Reads the fixture task's stored acceptance criteria through the public endpoint's service.
     *
     * @returns The criteria response.
     */
    const read = () => runWithTestAppDependencies(() => workItems.getAcceptanceCriteria(credential, 'core-team', 'task-1'))
    /**
     * Updates the fixture task's acceptance criteria at the revision last read.
     *
     * @param change - Replacement list or marks, plus any other patch fields.
     * @param key - Idempotency key.
     * @param fenced - Whether the agent's run fences the update.
     * @param expectedRevision - Revision the caller read; defaults to the current stored revision.
     * @returns The updated Work Item.
     */
    const update = async (change: Record<string, unknown>, key: string, fenced: boolean, expectedRevision?: number) => {
      const revision = expectedRevision ?? (await read()).revision
      return runWithTestAppDependencies(() => workItems.update(
        credential, 'core-team', 'task-1',
        { expectedRevision: revision, ...change },
        { requestId: key, idempotencyKey: key }, undefined,
        fenced ? { agentRunId: held.runId, instanceIdHash: held.instanceIdHash } : undefined,
      ))
    }
    const marked = await update({ acceptanceCriteria: [{ ...criteria[0], satisfied: true }, criteria[1]] }, 'mark', true)
    expect(written.at(-1)).toEqual([{ ...criteria[0], satisfied: true, satisfiedBy: 'agent' }, criteria[1]])
    // The closed public Work Item schema omits the criteria; they have their own endpoint.
    expect(marked).not.toHaveProperty('acceptanceCriteria')
    expect(await read()).toEqual({
      schemaVersion: 1, teamId: 'core-team', workItemId: 'task-1', revision: 2, items: [{ ...criteria[0], satisfied: true, satisfiedBy: 'agent' }, criteria[1]],
    })
    // Marks are applied to the stored list by the server, so an agent need not restate it.
    await update({ acceptanceCriteriaMarks: [{ id: criteria[1]?.id, satisfied: true }] }, 'mark-only', true)
    // The marks apply to the list stored by the previous update, so the first mark is kept.
    expect(written.at(-1)).toEqual([{ ...criteria[0], satisfied: true, satisfiedBy: 'agent' }, { ...criteria[1], satisfied: true, satisfiedBy: 'agent' }])
    expect(await read()).toMatchObject({ revision: 3, items: [{ ...criteria[0], satisfied: true }, { ...criteria[1], satisfied: true }] })
    await expect(update({ acceptanceCriteriaMarks: [{ id: 'c'.repeat(32), satisfied: true }] }, 'mark-unknown', true))
      .rejects.toMatchObject({ status: 400, code: 'InvalidAcceptanceCriteria' })
    await expect(update({ acceptanceCriteriaMarks: [{ id: criteria[1]?.id, satisfied: true }], acceptanceCriteria: criteria }, 'mark-both', true))
      .rejects.toMatchObject({ status: 400, code: 'InvalidAcceptanceCriteria' })
    // Rewording, adding, removing, or reordering is left to people.
    for (const [changed, key] of [
      [[{ ...criteria[0], text: 'Tests mostly pass' }, criteria[1]], 'reword'],
      [[...criteria, { text: 'New condition' }], 'add'],
      [[criteria[0]], 'remove'],
      [[criteria[1], criteria[0]], 'reorder'],
    ] as const) {
      await expect(update({ acceptanceCriteria: [...changed] }, key, true)).rejects.toMatchObject({ status: 403, code: 'AcceptanceCriteriaChangeForbidden' })
    }
    // Rejected changes write nothing, so the revision is unchanged.
    expect((await read()).revision).toBe(3)
    await update({ acceptanceCriteria: [criteria[0], { text: '  New condition  ' }] }, 'human', false)
    expect(written.at(-1)).toMatchObject([criteria[0], { text: 'New condition', satisfied: false }])
    // The new criterion receives a server-generated ID.
    expect(JSON.stringify(written.at(-1))).toMatch(/"id":"[0-9a-f]{32}","text":"New condition"/u)
    await expect(update({ acceptanceCriteria: [{ id: 'c'.repeat(32), text: 'Invented' }] }, 'invented', false))
      .rejects.toMatchObject({ status: 400, code: 'InvalidAcceptanceCriteria' })
    // Criterion IDs refer to the list the caller read, so a write at an older revision is a conflict.
    const current = await read()
    expect(current.revision).toBe(4)
    for (const [change, key] of [
      [{ acceptanceCriteria: current.items }, 'stale-replace'],
      [{ acceptanceCriteriaMarks: [{ id: criteria[0]?.id, satisfied: false }] }, 'stale-mark'],
    ] as const) {
      await expect(update(change, key, false, current.revision - 1)).rejects.toMatchObject({ status: 409, code: 'WorkItemRevisionConflict' })
    }
    expect(await read()).toEqual(current)
  })

  test('writes an estimate sent on its own into the stored schedule at the latest revision', async () => {
    const { projectOptions } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    // Opting in makes each update raise the stored revision, so stale writes are real conflicts.
    projectOptions.detailRevisions = {}
    const workItems = createCanonicalPublicWorkItemService()
    /**
     * Sends an estimate-only update for the fixture task.
     *
     * @param plannedEffortMinutes - Estimate in minutes, or null to clear it.
     * @param key - Idempotency key.
     * @param expectedRevision - Revision the caller read.
     * @returns The updated Work Item.
     */
    const update = (plannedEffortMinutes: number | null, key: string, expectedRevision: number) =>
      runWithTestAppDependencies(() => workItems.update(
        credential, 'core-team', 'task-1', { expectedRevision, plannedEffortMinutes },
        { requestId: key, idempotencyKey: key }, undefined,
      ))
    const before = await runWithTestAppDependencies(() => workItems.get(credential, 'core-team', 'task-1'))
    const { plannedEffortMinutes: _estimate, ...placement } = before.schedule
    // Only the estimate changes; the stored placement is kept.
    expect((await update(480, 'estimate', before.revision)).schedule).toEqual({ ...placement, plannedEffortMinutes: 480 })
    // The estimate is written into the schedule the server read, so a stale request is a conflict.
    await expect(update(600, 'estimate-stale', before.revision))
      .rejects.toMatchObject({ status: 409, code: 'WorkItemRevisionConflict' })
    expect((await update(null, 'estimate-clear', before.revision + 1)).schedule).toEqual(placement)
  })

  test('does not let another member reuse the holder instance ID to pass the fence', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const foreign = { ...createHeldRun('task-1', 'laptop-1'), assigneeUserId: 'sato@example.com' }
    store.seed(foreign)
    const workItems = createCanonicalPublicWorkItemService()
    await expect(runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: 'shared-instance' }, undefined, { instanceIdHash: hashAgentInstanceId('laptop-1') },
    ))).rejects.toMatchObject({ reason: 'agent_run_conflict' })
  })

  test('fences a public comment with condition checks and keeps unfenced comments unchanged', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const writes: Parameters<CollaborationClient['createComment']>[0][] = []
    setTestAppDependencies({ collaboration: createCollaborationStub({
      async createComment(input) {
        writes.push(input)
        return {
          id: `comment-${writes.length}`, rootCommentId: `comment-${writes.length}`, authorMemberKey: input.actorMemberKey,
          bodyMarkdown: input.bodyMarkdown, version: 1, mentionMemberKeys: [], reactions: [], acceptedResolutions: [],
          createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
        }
      },
    }) })
    const workItems = createCanonicalPublicWorkItemService()
    await expect(runWithTestAppDependencies(() => workItems.addComment(
      credential, 'core-team', 'task-1', 'progress', { requestId: 'comment', idempotencyKey: 'comment-1' },
      undefined, undefined, { instanceIdHash: hashAgentInstanceId('laptop-1') },
    ))).rejects.toMatchObject({ reason: 'agent_run_conflict' })
    expect(writes).toHaveLength(0)
    await runWithTestAppDependencies(() => workItems.addComment(
      credential, 'core-team', 'task-1', 'progress', { requestId: 'comment', idempotencyKey: 'comment-2' },
      undefined, undefined, { agentRunId: held.runId, instanceIdHash: held.instanceIdHash },
    ))
    await runWithTestAppDependencies(() => workItems.addComment(
      credential, 'core-team', 'task-1', 'human note', { requestId: 'comment', idempotencyKey: 'comment-3' },
    ))
    const fencedKeys = (writes[0]?.authorizationConditionChecks ?? [])
      .map((check) => String(check.ConditionCheck.Key?.recordKey ?? ''))
    expect(fencedKeys).toContain(`agent-run#${held.runId}`)
    expect(fencedKeys).toContain('agent-run-claim#task-1')
    // The comment writer conditions on the assignee it is given; the fence must not add a second
    // operation on the Work Item row, which DynamoDB rejects in one transaction.
    expect(writes[0]?.assigneeMemberKey).toBe('demo@example.com')
    expect(writes[0]?.authorizationConditionChecks?.some((check) => check.ConditionCheck.Key?.issueId !== undefined)).toBe(false)
    expect((writes[1]?.authorizationConditionChecks ?? [])
      .some((check) => String(check.ConditionCheck.Key?.recordKey ?? '').startsWith('agent-run'))).toBe(false)
  })

  test('heartbeats, finishes, and lists only the caller instance when asked', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    const otherHeld = createHeldRun('task-2', 'third-laptop')
    store.seed(held)
    store.seed(otherHeld)
    const receipts: unknown[] = []
    setTestAppDependencies({
      transactions: {
        /**
         * Records the receipt request and returns a receipt write for the transaction.
         *
         * @param input - Receipt to write.
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite(input) {
          receipts.push(input.response)
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    await expect(runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', held.runId, hashAgentInstanceId('laptop-1'))))
      .rejects.toMatchObject({ reason: 'agent_run_conflict' })
    await runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', held.runId, held.instanceIdHash))
    await expect(runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', held.runId, held.instanceIdHash)))
      .rejects.toMatchObject({ category: 'rate_limited' })

    const own = await runWithTestAppDependencies(() => service.list(
      credential, 'core-team', { state: 'active', instanceIdHash: held.instanceIdHash }, undefined, 50,
    ))
    expect(own.items.map((run) => run.runId)).toEqual([held.runId])

    await expect(runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'completed', instanceIdHash: hashAgentInstanceId('laptop-1') },
      { requestId: 'finish', idempotencyKey: 'finish-0' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-0', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'agent_run_conflict' })
    expect(receipts).toEqual([])
    const committed: unknown[][] = []
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      committed.push([...items])
      return commit(items, fenceItemCount)
    }
    const finished = await runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'completed', instanceIdHash: held.instanceIdHash },
      { requestId: 'finish', idempotencyKey: 'finish-1' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-1', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    expect(finished).toMatchObject({ state: 'finished', outcome: 'completed', finishedBy: 'agent' })
    // The close commits only against the Work Item revision the finish was authorized on.
    expect(committed[0]).toContainEqual({ ConditionCheck: expect.objectContaining({
      Key: expect.objectContaining({ issueId: 'task-1' }), ConditionExpression: 'revision = :expectedRevision',
    }) })
    expect(receipts).toEqual([{ status: 200, body: finished }])
    expect(store.state.claims.has(`${workspaceId}|core-team|task-1`)).toBe(false)
    expect(await runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'completed', instanceIdHash: held.instanceIdHash },
      { requestId: 'finish', idempotencyKey: 'finish-2' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-2', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).toMatchObject({ outcome: 'completed' })
    await expect(runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'failed', instanceIdHash: held.instanceIdHash },
      { requestId: 'finish', idempotencyKey: 'finish-3' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-3', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'agent_run_not_active' })
    // Once the run is closed, another instance learns only that it is no longer active.
    await expect(runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', held.runId, hashAgentInstanceId('laptop-1'))))
      .rejects.toMatchObject({ reason: 'agent_run_not_active' })
  })

  test('notifies the assignee of a failed finish only when the Team turned it on', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
      setTestAppDependencies({
        transactions: {
          /**
           * Returns a receipt write for the transaction.
           *
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite() {
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      const committed: { Put?: { Item?: Record<string, unknown> } }[][] = []
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        committed.push([...items])
        return commit(items, fenceItemCount)
      }
      const service = createCanonicalPublicAgentRunService()
      /**
       * Finishes a fresh run on a Work Item and returns the metadata of its audit event.
       *
       * @param workItemId - Work Item of the run.
       * @param outcome - Finish outcome.
       * @returns Audit metadata of the finish.
       */
      const finish = async (workItemId: string, outcome: 'failed' | 'completed') => {
        const held = createHeldRun(workItemId)
        store.seed(held)
        await runWithTestAppDependencies(() => service.finish(
          credential, 'core-team', held.runId, { outcome, instanceIdHash: held.instanceIdHash },
          { requestId: 'finish', idempotencyKey: `finish-${workItemId}-${outcome}` },
          { credentialId: 'agent-key', idempotencyKey: `finish-${workItemId}-${outcome}`, requestFingerprint: 'fp', reservationId: 'reservation' },
        ))
        return committed.at(-1)?.find((item) => item.Put?.Item?.eventType === 'agent-run.finished')?.Put?.Item?.metadata
      }
      expect(await finish('task-1', 'failed')).toEqual(expect.not.objectContaining({ notificationCandidates: expect.anything() }))
      store.state.settings.set(`${workspaceId}|core-team`, { ...createDefaultAgentSettings('core-team'), notifyAssigneeOfRunEvents: true })
      expect(await finish('task-1', 'failed')).toMatchObject({
        notificationTitle: 'Agent Run failed',
        notificationCandidates: [{ memberKey: 'demo@example.com', reason: 'agent-run-failed' }],
      })
      expect(await finish('task-1', 'completed')).toEqual(expect.not.objectContaining({ notificationCandidates: expect.anything() }))
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('hides a run the active index still lists after it closed', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    store.applyTransactItems(store.createCloseItems(finishAgentRun(held, 'released', 'sato@example.com', new Date())))
    // The index projection lags and still returns the pre-release image.
    store.listActiveRuns = async () => ({ runs: [held] })
    const service = createCanonicalPublicAgentRunService()
    const page = await runWithTestAppDependencies(() => service.list(credential, 'core-team', { state: 'active' }, undefined, 50))
    expect(page.items).toEqual([])
  })

  test('finds the run that claims a Work Item before the active index lists it', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    // The index has not caught up with the start yet.
    store.listActiveRuns = async () => ({ runs: [] })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Lists the active run of the fixture Work Item, optionally for one instance.
     *
     * @param instanceId - Raw instance ID to filter by.
     * @returns Listed run IDs.
     */
    const claimedBy = async (instanceId?: string) => (await runWithTestAppDependencies(() => service.list(credential, 'core-team', {
      state: 'active', workItemId: 'task-1', ...(instanceId ? { instanceIdHash: hashAgentInstanceId(instanceId) } : {}),
    }, undefined, 50))).items.map((run) => run.runId)
    expect(await claimedBy()).toEqual([held.runId])
    expect(await claimedBy('laptop-1')).toEqual([held.runId])
    expect(await claimedBy('other-laptop')).toEqual([])
    store.applyTransactItems(store.createCloseItems(finishAgentRun(held, 'completed', 'agent', new Date())))
    expect(await claimedBy('laptop-1')).toEqual([])

    // A claim read just before its run closed is read again rather than reported as inconsistent.
    const successor = createHeldRun('task-1', 'laptop-2')
    store.seed(successor)
    const getClaim = store.getClaim.bind(store)
    let staleReads = 1
    store.getClaim = async (directoryId, teamId, workItemId) => {
      const claim = await getClaim(directoryId, teamId, workItemId)
      if (staleReads === 0 || !claim) return claim
      staleReads -= 1
      return { ...claim, runId: held.runId }
    }
    expect(await claimedBy()).toEqual([successor.runId])
    // A claim that keeps naming a finished run is still an integrity failure.
    staleReads = 2
    await expect(claimedBy()).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    // So is a claim whose recorded holder differs from the active run it names.
    store.getClaim = async (directoryId, teamId, workItemId) => {
      const claim = await getClaim(directoryId, teamId, workItemId)
      return claim ? { ...claim, instanceIdHash: hashAgentInstanceId('someone-else') } : claim
    }
    await expect(claimedBy()).rejects.toMatchObject({ category: 'temporarily_unavailable' })
  })

  test('stops an agent whose run a person released, even when it omits the run ID', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    store.applyTransactItems(store.createCloseItems(finishAgentRun(held, 'released', 'sato@example.com', new Date())))
    const workItems = createCanonicalPublicWorkItemService()
    /**
     * Renames the fixture task as an agent instance that omits the run ID.
     *
     * @param instanceId - Raw instance ID.
     * @param key - Idempotency key.
     * @returns The updated Work Item.
     */
    const update = (instanceId: string, key: string) => runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: key }, undefined, { instanceIdHash: hashAgentInstanceId(instanceId) },
    ))
    await expect(update('laptop-1', 'released-1')).rejects.toMatchObject({ reason: 'agent_run_not_active' })
    // Another instance, and an instance whose newer own run completed, may still update the task.
    await update('laptop-2', 'released-2')
    const next = createHeldRun('task-1', 'laptop-1')
    store.applyTransactItems(store.createStartItems(next))
    store.applyTransactItems(store.createCloseItems(finishAgentRun(next, 'completed', 'agent', new Date())))
    await update('laptop-1', 'released-3')
  })

  test('keeps a released instance stopped after another instance runs the Work Item', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const released = createHeldRun('task-1', 'laptop-1')
    store.seed(released)
    store.applyTransactItems(store.createCloseItems(finishAgentRun(released, 'released', 'sato@example.com', new Date())))
    const other = createHeldRun('task-1', 'laptop-2')
    store.applyTransactItems(store.createStartItems(other))
    store.applyTransactItems(store.createCloseItems(finishAgentRun(other, 'completed', 'agent', new Date())))
    const workItems = createCanonicalPublicWorkItemService()
    await expect(runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: 'late-released' }, undefined, { instanceIdHash: hashAgentInstanceId('laptop-1') },
    ))).rejects.toMatchObject({ reason: 'agent_run_not_active' })
  })

  test('fences a held claim through its run and fails closed when that run is inconsistent', async () => {
    const { store, observed } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    const workItems = createCanonicalPublicWorkItemService()
    /**
     * Renames the fixture task as the claim holder without naming its run.
     *
     * @param key - Idempotency key.
     * @returns The updated Work Item.
     */
    const update = (key: string) => runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: key }, undefined, { instanceIdHash: held.instanceIdHash },
    ))
    await update('held-1')
    expect(JSON.stringify(observed.at(-1))).toContain(`agent-run#${held.runId}`)
    store.state.runs.set(`${workspaceId}|core-team|${held.runId}`, finishAgentRun(held, 'completed', 'agent', new Date()))
    await expect(update('held-2')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
  })

  test('rejects an instance-only update when a person releases the run during the request', async () => {
    let releaseBeforeCommit: (() => void) | undefined
    const { store } = configureUnstartedAssignedWorkItem({
      statusCategory: 'started',
      beforeCommit: () => releaseBeforeCommit?.(),
    })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    releaseBeforeCommit = () => {
      releaseBeforeCommit = undefined
      store.applyTransactItems(store.createCloseItems(finishAgentRun(held, 'released', 'sato@example.com', new Date())))
    }
    const workItems = createCanonicalPublicWorkItemService()
    await expect(runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: 'race-1' }, undefined, { instanceIdHash: held.instanceIdHash },
    ))).rejects.toMatchObject({ reason: 'agent_run_not_active' })
  })

  test('releases an active run in the same transaction that deletes its Work Item', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const fences = await runWithTestAppDependencies(async () => {
      const principal = await resolveDeveloperCredentialPrincipal(credential, { permission: 'work-items.write', teamId: 'core-team', evaluateProjectScopes: true })
      return createAgentRunDeletionFences(principal, 'core-team', 'task-1', createMutationAuditContext({
        workspaceId, actor: { id: 'demo@example.com', kind: 'user' }, idempotencyKey: 'delete-1',
        request: { method: 'DELETE', path: '/api/v1/work-items/task-1', body: {} },
        source: { kind: 'api', requestId: 'delete-request', method: 'DELETE', route: '/api/v1/work-items/task-1' },
      }), new Date())
    })
    expect(fences.every((fence) => fence.kind === 'agent-runs')).toBe(true)
    expect(fences.length).toBeGreaterThanOrEqual(2)
    store.applyTransactItems(fences.map((fence) => fence.transactWriteItem))
    expect(store.state.claims.has(`${workspaceId}|core-team|task-1`)).toBe(false)
    expect(await store.getRun(workspaceId, 'core-team', held.runId)).toMatchObject({ state: 'finished', outcome: 'released', finishedBy: 'demo@example.com' })
    // Work Item IDs can be reused after deletion, so the released instance stays revoked on the ID.
    expect(store.state.revocations.size).toBe(1)
    const workItems = createCanonicalPublicWorkItemService()
    await expect(runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Recreated' },
      { requestId: 'update', idempotencyKey: 'after-delete-1' }, undefined, { instanceIdHash: held.instanceIdHash },
    ))).rejects.toMatchObject({ reason: 'agent_run_not_active' })
  })

  test('keeps Agent Run audit events apart from the Work Item event in the same transaction', () => {
    const previous = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const context = createMutationAuditContext({
        workspaceId, actor: { id: 'demo@example.com', kind: 'user' }, idempotencyKey: 'start-1',
        request: { method: 'POST', path: '/api/v1/work-items/task-1/agent-runs', body: {} },
        source: { kind: 'api', requestId: 'start', method: 'POST', route: '/api/v1/work-items/task-1/agent-runs' },
      })
      const run = createHeldRun('task-1')
      const workItemEventId = createAuditEventId(context, 'work-item.updated', { type: 'work-item', id: 'team/core-team/issue/task-1' })
      const shared = createAgentRunAuditPut(
        context, run, 'started', 'Agent Run started.', { projectId: 'project-1' }, AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM,
      )
      const standalone = createAgentRunAuditPut(context, run, 'finished', 'Agent Run finished.', { projectId: undefined })
      const unscoped = createAgentRunAuditPut(context, run, 'released', 'Agent Run released.', undefined)
      expect(shared?.Put?.Item?.eventId).toBeString()
      expect(shared?.Put?.Item?.eventId).not.toBe(workItemEventId)
      expect(standalone?.Put?.Item?.eventId).toBe(workItemEventId)
      // Webhook delivery trusts only a Project scope that the same transaction fenced.
      expect(shared?.Put?.Item?.metadata).toMatchObject({ projectId: 'project-1', projectScopeRecorded: true })
      expect(standalone?.Put?.Item?.metadata).toMatchObject({ projectScopeRecorded: true })
      expect(standalone?.Put?.Item?.metadata).not.toHaveProperty('projectId')
      expect(unscoped?.Put?.Item?.metadata).not.toHaveProperty('projectScopeRecorded')
    } finally {
      if (previous === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previous
    }
  })

  test('stops heartbeats after a reassignment but still lets the former assignee finish', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', assigneeUserId: 'sato@example.com' })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    await expect(runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', held.runId, held.instanceIdHash)))
      .rejects.toMatchObject({ reason: 'agent_run_forbidden' })
    expect(await runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'paused', instanceIdHash: held.instanceIdHash },
      { requestId: 'finish', idempotencyKey: 'finish-reassigned' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-reassigned', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).toMatchObject({ state: 'finished', outcome: 'paused' })
    expect(store.state.claims.size).toBe(0)
  })

  test('refuses run-fenced updates and comments from the former assignee after a reassignment', async () => {
    const { store, observed } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', assigneeUserId: 'sato@example.com' })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    const writes: unknown[] = []
    setTestAppDependencies({ collaboration: createCollaborationStub({
      async createComment(input) {
        writes.push(input)
        throw new Error('The comment must not be written.')
      },
    }) })
    const workItems = createCanonicalPublicWorkItemService()
    for (const fence of [{ agentRunId: held.runId, instanceIdHash: held.instanceIdHash }, { instanceIdHash: held.instanceIdHash }]) {
      await expect(runWithTestAppDependencies(() => workItems.update(
        credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
        { requestId: 'update', idempotencyKey: `reassigned-${fence.agentRunId ?? 'instance'}` }, undefined, fence,
      ))).rejects.toMatchObject({ reason: 'agent_run_forbidden' })
      await expect(runWithTestAppDependencies(() => workItems.addComment(
        credential, 'core-team', 'task-1', 'progress', { requestId: 'comment', idempotencyKey: `reassigned-comment-${fence.agentRunId ?? 'instance'}` },
        undefined, undefined, fence,
      ))).rejects.toMatchObject({ reason: 'agent_run_forbidden' })
    }
    expect(observed).toHaveLength(0)
    expect(writes).toHaveLength(0)
    expect(store.state.runs.get(`${workspaceId}|core-team|${held.runId}`)?.leaseExpiresAt).toBe(held.leaseExpiresAt)
  })

  test('rejects a start when Agent settings change before it commits', async () => {
    let saveBeforeCommit = true
    const { store } = configureUnstartedAssignedWorkItem({
      beforeCommit: () => {
        if (!saveBeforeCommit) return
        saveBeforeCommit = false
        store.state.settings.set(`${workspaceId}|core-team`, {
          ...createDefaultAgentSettings('core-team'), revision: 1, leaseMinutes: 5, updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
        })
      },
    })
    const service = createCanonicalPublicAgentRunService()
    await expect(runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1' }),
      { requestId: 'start', idempotencyKey: 'start-settings-race' },
      { credentialId: 'agent-key', idempotencyKey: 'start-settings-race', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toThrow('Agent settings changed during the request. Retry the start.')
    expect(store.state.claims.size).toBe(0)
  })

  test('rejects a start of a Team without settings when the Workspace defaults change before it commits', async () => {
    let saveBeforeCommit = true
    const { store } = configureUnstartedAssignedWorkItem({
      beforeCommit: () => {
        if (!saveBeforeCommit) return
        saveBeforeCommit = false
        store.state.workspaceDefaults.set(workspaceId, {
          ...createDefaultWorkspaceAgentDefaults(), revision: 1, leaseMinutes: 5, updatedAt: new Date().toISOString(), updatedBy: 'admin@example.com',
        })
      },
    })
    const service = createCanonicalPublicAgentRunService()
    await expect(runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1' }),
      { requestId: 'start', idempotencyKey: 'start-defaults-race' },
      { credentialId: 'agent-key', idempotencyKey: 'start-defaults-race', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toThrow('Agent settings changed during the request. Retry the start.')
    expect(store.state.claims.size).toBe(0)
  })

  test('starts only from a ready status when the Team lists ready statuses', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, readyStatusIds: ['ready'], updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const service = createCanonicalPublicAgentRunService()
    const start = (key: string) => runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1' }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // The fake Work Item is in the `todo` status, which the Team did not mark as ready.
    await expect(start('start-not-ready')).rejects.toMatchObject({ category: 'conflict', reason: 'not_ready', pointer: '/workflowStatusId' })
    expect(store.state.claims.size).toBe(0)
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 2, readyStatusIds: ['ready', 'todo'], updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    expect(await start('start-ready')).toMatchObject({ run: { state: 'active' } })
  })

  test('refuses to start while the Team does not accept new runs, and starts again once it does', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, acceptNewRuns: false, updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const service = createCanonicalPublicAgentRunService()
    const start = (key: string) => runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1' }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    await expect(start('start-stopped')).rejects.toMatchObject({ category: 'conflict', reason: 'not_ready', pointer: '/acceptNewRuns' })
    expect(store.state.claims.size).toBe(0)
    expect(await runWithTestAppDependencies(() => service.getContext(credential, 'core-team'))).toMatchObject({ acceptNewRuns: false })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 2, updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    expect(await start('start-accepted')).toMatchObject({ run: { state: 'active' } })
  })

  test('starts only a Work Item with acceptance criteria when the Team requires them', async () => {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem()
    projectOptions.configurationCustomFields = [{ id: 'acceptance', name: 'Acceptance', type: 'text', required: false, sortOrder: 0 }]
    configureFakeProjectClients(true, projectOptions)
    setTestAppDependencies({
      agentRuns: store,
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, requireAcceptanceCriteria: true, acceptanceCriteriaFieldId: 'acceptance',
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const service = createCanonicalPublicAgentRunService()
    const start = (key: string) => runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1' }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    await expect(start('start-no-criteria')).rejects.toMatchObject({ reason: 'not_ready', pointer: '/acceptanceCriteria' })
    projectOptions.detailCustomFieldValues = { acceptance: '   ' }
    await expect(start('start-blank-field')).rejects.toMatchObject({ reason: 'not_ready' })
    expect(store.state.claims.size).toBe(0)
    // The Team's custom field counts when the Work Item has no canonical criteria.
    projectOptions.detailCustomFieldValues = { acceptance: 'Signup works on mobile' }
    expect(await start('start-field')).toMatchObject({ run: { state: 'active' } })
  })

  test('starts external text only after a person checked it when the Team requires it', async () => {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem()
    setTestAppDependencies({
      agentRuns: store,
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, requireOriginReview: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Starts the Work Item from one laptop.
     *
     * @param key - Idempotency key, distinct for each attempt.
     * @returns The start response.
     */
    const start = (key: string) => runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1' }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    projectOptions.detailOrigin = { kind: 'external-request', channel: 'form' }
    await expect(start('start-unchecked')).rejects.toMatchObject({ reason: 'not_ready', pointer: '/origin' })
    expect(store.state.claims.size).toBe(0)
    projectOptions.detailOrigin = {
      kind: 'external-request', channel: 'form', review: { reviewedBy: 'manager@example.com', reviewedAt: '2026-06-08T01:00:00.000Z' },
    }
    expect(await start('start-checked')).toMatchObject({ run: { state: 'active' } })
  })

  test('takes over a stalled run of another instance only when the Team allows it', async () => {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    // The stalled run started on a server whose clock is ahead of this one.
    const stalled = {
      ...createHeldRun('task-1', 'laptop-1'),
      startedAt: new Date(Date.now() + 60_000).toISOString(), leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    }
    store.seed(stalled)
    // Receipts prepared for a transaction and receipts of transactions that committed are kept apart,
    // so a cancelled take over is shown to leave no receipt behind.
    const preparedReceipts: unknown[] = []
    const committedReceipts: unknown[] = []
    setTestAppDependencies({
      transactions: {
        /**
         * Records the receipt request and returns a receipt write that carries the response.
         *
         * @param input - Receipt to write.
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite(input) {
          preparedReceipts.push(input.response)
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true, response: input.response } } } }
        },
      },
    })
    const commitAndRecordReceipts = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      await commitAndRecordReceipts(items, fenceItemCount)
      for (const item of items) {
        if (item.Put?.TableName === 'DeveloperPlatformTable') committedReceipts.push(item.Put.Item?.['response'])
      }
    }
    const service = createCanonicalPublicAgentRunService()
    /**
     * Takes over the stalled run as an instance.
     *
     * @param instanceId - Raw instance ID taking over.
     * @param key - Idempotency key.
     * @returns The take over response.
     */
    const takeOver = (instanceId: string, key: string) => runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', stalled.runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId(instanceId) },
      { requestId: 'take-over', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    await expect(takeOver('laptop-2', 'take-over-0')).rejects.toMatchObject({ reason: 'agent_run_takeover_disabled' })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    // A take over starts a new run on the text, so it waits for a person's check like a start (ADR 0148).
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true, requireOriginReview: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    projectOptions.detailOrigin = { kind: 'external-request', channel: 'email' }
    await expect(takeOver('laptop-2', 'take-over-unchecked')).rejects.toMatchObject({ reason: 'not_ready', pointer: '/origin' })
    delete projectOptions.detailOrigin
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    await expect(takeOver('laptop-1', 'take-over-1')).rejects.toMatchObject({ reason: 'agent_run_conflict' })
    // A heartbeat that renews the lease before the commit wins, even though the successor would start
    // after the stalled run's start time: the lease is compared with the real time of the take over.
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      const current = store.state.runs.get(`${workspaceId}|core-team|${stalled.runId}`)
      if (current) store.state.runs.set(`${workspaceId}|core-team|${stalled.runId}`, { ...current, leaseExpiresAt: new Date(Date.now() + 30_000).toISOString() })
      return commit(items, fenceItemCount)
    }
    await expect(takeOver('laptop-2', 'take-over-renewed')).rejects.toMatchObject({ category: 'conflict' })
    store.state.runs.set(`${workspaceId}|core-team|${stalled.runId}`, structuredClone(stalled))
    // The cancelled transaction prepared a receipt but committed none.
    expect(preparedReceipts).toHaveLength(1)
    expect(committedReceipts).toEqual([])

    const taken = await takeOver('laptop-2', 'take-over-2')
    expect(taken.supersededRun).toMatchObject({ runId: stalled.runId, state: 'finished', outcome: 'superseded', finishedBy: 'demo@example.com' })
    expect(taken.run).toMatchObject({ workItemId: 'task-1', state: 'active', runtime: 'codex', stalled: false })
    // The successor is listed after the stalled run, while its heartbeat keeps this server's clock.
    expect(Date.parse(taken.run.startedAt)).toBeGreaterThan(Date.parse(stalled.startedAt))
    expect(Date.parse(taken.run.lastHeartbeatAt)).toBeLessThanOrEqual(Date.now())
    expect(preparedReceipts).toHaveLength(2)
    expect(committedReceipts).toEqual([{ status: 201, body: taken }])
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toMatchObject({
      runId: taken.run.runId, instanceIdHash: hashAgentInstanceId('laptop-2'),
    })
    // The successor's claim fences the superseded instance, and its revocation keeps fencing it later.
    expect(store.state.revocations.size).toBe(1)
    const workItems = createCanonicalPublicWorkItemService()
    await expect(runWithTestAppDependencies(() => workItems.update(
      credential, 'core-team', 'task-1', { expectedRevision: 1, title: 'Renamed' },
      { requestId: 'update', idempotencyKey: 'after-take-over' }, undefined, { instanceIdHash: stalled.instanceIdHash },
    ))).rejects.toMatchObject({ reason: 'agent_run_conflict' })
    await expect(runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', stalled.runId, stalled.instanceIdHash)))
      .rejects.toMatchObject({ reason: 'agent_run_not_active' })
    await expect(takeOver('laptop-3', 'take-over-3')).rejects.toMatchObject({ reason: 'agent_run_not_active' })
  })

  test('audits a take over with stable event types and points conflicts at instanceId', async () => {
    const previous = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
      store.state.settings.set(`${workspaceId}|core-team`, {
        ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
        updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
      })
      const live = createHeldRun('task-1', 'laptop-1')
      store.seed(live)
      setTestAppDependencies({
        transactions: {
          /**
           * Returns a receipt write for the transaction.
           *
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite() {
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      const committed: unknown[][] = []
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        committed.push([...items])
        return commit(items, fenceItemCount)
      }
      const service = createCanonicalPublicAgentRunService()
      /**
       * Takes over the fixture run as another instance.
       *
       * @param key - Idempotency key.
       * @returns The take over response.
       */
      const takeOver = (key: string) => runWithTestAppDependencies(() => service.takeOver(
        credential, 'core-team', 'task-1', live.runId,
        { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
        { requestId: 'take-over', idempotencyKey: key },
        { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
      ))
      await expect(takeOver('live')).rejects.toMatchObject({ reason: 'agent_run_conflict', pointer: '/instanceId' })
      store.state.runs.set(`${workspaceId}|core-team|${live.runId}`, { ...live, leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() })
      await takeOver('stalled')
      const auditTypes = (committed[0] ?? []).flatMap((item) => {
        if (typeof item !== 'object' || item === null || !('Put' in item)) return []
        const put = item.Put
        if (typeof put !== 'object' || put === null || !('TableName' in put) || put.TableName !== 'AuditEvents') return []
        return 'Item' in put && typeof put.Item === 'object' && put.Item !== null && 'eventType' in put.Item ? [put.Item.eventType] : []
      })
      expect(auditTypes).toEqual(['agent-run.taken-over', 'agent-run.started'])
    } finally {
      if (previous === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previous
    }
  })

  test('classifies a take over cancelled by a concurrent settings change', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const settingsKey = `${workspaceId}|core-team`
    const enabled = {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    }
    store.state.settings.set(settingsKey, enabled)
    const stalled = { ...createHeldRun('task-1', 'laptop-1'), leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }
    store.seed(stalled)
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Takes over the stalled run while a concurrent change cancels the transaction.
     *
     * @param change - Settings written by the concurrent request, or undefined for an unrelated cancellation.
     * @param key - Idempotency key.
     * @returns The take over response.
     */
    const takeOverDuring = (change: typeof enabled | undefined, key: string) => {
      store.state.settings.set(settingsKey, enabled)
      store.commit = async () => {
        if (change) store.state.settings.set(settingsKey, change)
        throw createAgentRunCommitConflictError()
      }
      return runWithTestAppDependencies(() => service.takeOver(
        credential, 'core-team', 'task-1', stalled.runId,
        { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
        { requestId: 'take-over', idempotencyKey: key },
        { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
      ))
    }
    await expect(takeOverDuring({ ...enabled, revision: 2, allowTakeoverAfterLeaseExpiry: false }, 'disabled'))
      .rejects.toMatchObject({ reason: 'agent_run_takeover_disabled' })
    // Stopping new Runs is reported first, even when take over was also turned off.
    await expect(takeOverDuring(
      { ...enabled, revision: 2, acceptNewRuns: false, allowTakeoverAfterLeaseExpiry: false },
      'stopped',
    )).rejects.toMatchObject({ reason: 'not_ready', pointer: '/acceptNewRuns' })
    await expect(takeOverDuring({ ...enabled, revision: 2, leaseMinutes: 45 }, 'changed'))
      .rejects.toMatchObject({ category: 'conflict' })
    // A cancellation with nothing changed, such as an identical request's receipt, stays retryable.
    await expect(takeOverDuring(undefined, 'unrelated')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
  })

  test('fences the caller\'s access when it takes over and reports access that changed meanwhile', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const stalled = { ...createHeldRun('task-1', 'laptop-1'), leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }
    store.seed(stalled)
    let planningRevision = 3
    const planning = getTestAppDependencies().workItems.planning
    planning.getAuthorizationRevision = async () => planningRevision
    setTestAppDependencies({
      planning,
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Takes over the stalled run as another instance.
     *
     * @param key - Idempotency key.
     * @returns The take over response.
     */
    const takeOver = (key: string) => runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', stalled.runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'take-over', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    const commit = store.commit.bind(store)
    // Team or Project access changes after authorization, so the commit's access guard cancels it.
    store.commit = async () => {
      planningRevision += 1
      throw createAgentRunCommitConflictError()
    }
    await expect(takeOver('access-changed')).rejects.toMatchObject({ code: 'WorkItemAuthorizationChanged' })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)?.runId).toBe(stalled.runId)
    // An Enterprise Identity control change cancels the commit the same way and is reported the same way.
    const enterpriseIdentity = new InMemoryEnterpriseIdentityClient()
    const getSnapshot = enterpriseIdentity.getSnapshot.bind(enterpriseIdentity)
    let controlRevisionShift = 0
    enterpriseIdentity.getSnapshot = async (id) => {
      const snapshot = await getSnapshot(id)
      return { ...snapshot, controlRevision: (snapshot.controlRevision ?? 0) + controlRevisionShift }
    }
    setTestAppDependencies({ enterpriseIdentity })
    store.commit = async () => {
      controlRevisionShift += 1
      throw createAgentRunCommitConflictError()
    }
    await expect(takeOver('control-changed')).rejects.toMatchObject({ code: 'WorkItemAuthorizationChanged' })
    controlRevisionShift = 0
    // A member deactivated during the request fails the membership guard even if its version stays the same,
    // and the caller gets the same answer as a new request; the stalled run keeps its claim and no successor is saved.
    const workspaceAccess = getTestAppDependencies().workspace.workspaceAccess
    const member = await workspaceAccess.getActiveMember(workspaceId, 'demo@example.com')
    let deactivated = false
    setTestAppDependencies({
      workspaceAccess: {
        ...workspaceAccess,
        /**
         * Reads the caller's membership, which the test deactivates during the commit.
         *
         * @param id - Workspace ID.
         * @param memberKey - Member key.
         * @returns The active member, or undefined once deactivated.
         */
        async getActiveMember(id, memberKey) {
          return deactivated ? undefined : await workspaceAccess.getActiveMember(id, memberKey)
        },
      },
    })
    store.commit = async () => {
      deactivated = true
      throw createAgentRunCommitConflictError()
    }
    await expect(takeOver('member-deactivated')).rejects.toMatchObject({ status: 403 })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)?.runId).toBe(stalled.runId)
    expect([...store.state.runs.values()].map((run) => run.runId)).toEqual([stalled.runId])
    deactivated = false

    const committed: unknown[][] = []
    store.commit = async (items, fenceItemCount) => {
      committed.push([...items])
      return commit(items, fenceItemCount)
    }
    const taken = await takeOver('stable')
    // The commit fails if the caller's membership or Team and Project access changed since authorization.
    expect(committed[0]).toContainEqual({ ConditionCheck: expect.objectContaining({
      Key: { workspaceId, recordKey: 'MEMBER#demo@example.com' },
      // The guard requires the member to stay active at the version observed during authorization.
      ConditionExpression: expect.stringContaining('#authorization'),
    }) })
    const memberCheck = (committed[0] ?? []).find((item) => isRecord(item) && isRecord(item.ConditionCheck) &&
      isRecord(item.ConditionCheck.Key) && item.ConditionCheck.Key.recordKey === 'MEMBER#demo@example.com')
    const memberCondition = isRecord(memberCheck) && isRecord(memberCheck.ConditionCheck) ? memberCheck.ConditionCheck : {}
    expect(Object.values(isRecord(memberCondition.ExpressionAttributeNames) ? memberCondition.ExpressionAttributeNames : {}))
      .toEqual(expect.arrayContaining(['status', 'version']))
    expect(Object.values(isRecord(memberCondition.ExpressionAttributeValues) ? memberCondition.ExpressionAttributeValues : {}))
      .toEqual(expect.arrayContaining(['active', member?.version]))
    expect(committed[0]).toContainEqual({ ConditionCheck: expect.objectContaining({
      Key: { workspaceId: `FENCE#${workspaceId}`, recordKey: 'META' },
    }) })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)?.runId).toBe(taken.run.runId)
  })

  test('resumes a started Work Item after a paused run with a linked run, audit, and history', async () => {
    const previous = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
      const held = createHeldRun('task-1', 'laptop-1')
      store.seed(held)
      store.applyTransactItems(store.createCloseItems(finishAgentRun(held, 'paused', 'agent', new Date()), held.instanceIdHash, true))
      const receipts: unknown[] = []
      setTestAppDependencies({
        transactions: {
          /**
           * Records the receipt request and returns a receipt write for the transaction.
           *
           * @param input - Receipt to write.
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite(input) {
            receipts.push(input.response)
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      const committed: unknown[][] = []
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        committed.push([...items])
        return commit(items, fenceItemCount)
      }
      const service = createCanonicalPublicAgentRunService()
      /**
       * Resumes the Work Item as an instance.
       *
       * @param instanceId - Raw instance ID resuming the Work Item.
       * @param key - Idempotency key.
       * @param expectedRevision - Revision the agent read.
       * @returns The resume response.
       */
      const resume = (instanceId: string, key: string, expectedRevision = 1) => runWithTestAppDependencies(() => service.resume(
        credential, 'core-team', 'task-1',
        { expectedRevision, runtime: 'claude-code', agentName: 'Claude', instanceIdHash: hashAgentInstanceId(instanceId) },
        { requestId: 'resume', idempotencyKey: key },
        { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
      ))
      await expect(resume('laptop-2', 'stale', 2)).rejects.toMatchObject({ status: 409 })
      const resumed = await resume('laptop-2', 'resume-1')
      expect(resumed.resumedFromRun).toMatchObject({ runId: held.runId, state: 'finished', outcome: 'paused' })
      expect(resumed.run).toMatchObject({ workItemId: 'task-1', state: 'active', runtime: 'claude-code', startRevision: 1 })
      // The closed Public API schema does not carry the link; the stored run and the Web view do.
      expect(resumed.run).not.toHaveProperty('resumedFromRunId')
      expect(store.state.runs.get(`${workspaceId}|core-team|${resumed.run.runId}`)).toMatchObject({ resumedFromRunId: held.runId })
      expect(receipts).toEqual([{ status: 201, body: resumed }])
      expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toMatchObject({
        runId: resumed.run.runId, instanceIdHash: hashAgentInstanceId('laptop-2'),
      })
      const audit = (committed[0] ?? []).flatMap((item) => {
        if (typeof item !== 'object' || item === null || !('Put' in item)) return []
        const put = item.Put
        if (typeof put !== 'object' || put === null || !('TableName' in put) || put.TableName !== 'AuditEvents') return []
        return 'Item' in put ? [put.Item] : []
      })
      expect(audit).toMatchObject([{ eventType: 'agent-run.resumed', metadata: { runId: resumed.run.runId, resumedFromRunId: held.runId } }])
      // A second resume meets the new run's claim.
      await expect(resume('laptop-3', 'resume-2')).rejects.toMatchObject({ reason: 'agent_run_conflict' })
      const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', {
        headers: { Authorization: 'Bearer test-token' },
      })
      expect(await history.json()).toMatchObject({ items: [
        { runId: resumed.run.runId, state: 'active', resumedFromRunId: held.runId },
        { runId: held.runId, state: 'finished', outcome: 'paused' },
      ] })
    } finally {
      if (previous === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previous
    }
  })

  test('resumes only a started Work Item of the caller in a resumable status', async () => {
    const service = createCanonicalPublicAgentRunService()
    /**
     * Resumes the Work Item as a new instance.
     *
     * @param key - Idempotency key.
     * @returns The resume response.
     */
    const resume = (key: string) => runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'resume', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    configureUnstartedAssignedWorkItem({ statusCategory: 'unstarted' })
    await expect(resume('unstarted')).rejects.toMatchObject({ reason: 'invalid_transition' })
    configureUnstartedAssignedWorkItem({ statusCategory: 'started', assigneeUserId: 'sato@example.com' })
    await expect(resume('other-assignee')).rejects.toMatchObject({ reason: 'agent_run_forbidden' })
    const { store, projectOptions } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, resumableStatusIds: ['review'],
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    await expect(resume('not-resumable')).rejects.toMatchObject({ reason: 'not_resumable' })
    // A resume starts a new run on the text, so it waits for a person's check like a start (ADR 0148).
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 2, resumableStatusIds: ['in-progress'], requireOriginReview: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    projectOptions.detailOrigin = { kind: 'imported', channel: 'connector' }
    await expect(resume('unchecked-origin')).rejects.toMatchObject({ reason: 'not_ready', pointer: '/origin' })
    delete projectOptions.detailOrigin
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 2, resumableStatusIds: ['in-progress'],
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    // A started Work Item without any earlier run can be resumed explicitly, with no link.
    const resumed = await resume('no-history')
    expect(resumed.resumedFromRun).toBeUndefined()
    expect(store.state.runs.get(`${workspaceId}|core-team|${resumed.run.runId}`)).not.toHaveProperty('resumedFromRunId')
  })

  test('reports a resume cancelled by an Enterprise control change as an authorization change', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    store.seed(finishAgentRun(createHeldRun('task-1', 'laptop-1'), 'paused', 'agent', new Date()))
    /** Enterprise identity whose control revision moves when the test says so, keeping the caller's access. */
    class MovingControlEnterpriseIdentity extends InMemoryEnterpriseIdentityClient {
      /** Added to the stored control revision. */
      controlRevisionShift = 0

      /**
       * Returns the stored snapshot with the shifted control revision.
       *
       * @param workspaceId - Workspace to read.
       * @returns The snapshot.
       */
      override async getSnapshot(workspaceId: string) {
        const snapshot = await super.getSnapshot(workspaceId)
        return { ...snapshot, controlRevision: (snapshot.controlRevision ?? 0) + this.controlRevisionShift }
      }
    }
    const enterpriseIdentity = new MovingControlEnterpriseIdentity()
    setTestAppDependencies({
      enterpriseIdentity,
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    // The control revision changes after authorization, and the commit's Enterprise control check fails.
    store.commit = async () => {
      enterpriseIdentity.controlRevisionShift = 1
      throw createAgentRunCommitConflictError()
    }
    await expect(runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'resume', idempotencyKey: 'enterprise-control' },
      { credentialId: 'agent-key', idempotencyKey: 'enterprise-control', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ status: 409, code: 'WorkItemAuthorizationChanged' })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
  })

  test('links a resume to the newest run read strongly, not to a lagging history index', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const older = finishAgentRun(createHeldRun('task-1', 'laptop-1'), 'paused', 'agent', new Date())
    const newer = finishAgentRun(createHeldRun('task-1', 'laptop-1'), 'paused', 'agent', new Date())
    store.seed(older)
    store.seed(newer)
    // The history index has not caught up with the newer run yet.
    store.listWorkItemRuns = async () => ({ runs: [structuredClone(older)] })
    /**
     * Resumes the Work Item as another instance.
     *
     * @param key - Idempotency key.
     * @returns The resume response.
     */
    const resume = (key: string) => runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'resume', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // A run that starts and ends while the resume is in flight makes it conflict instead of linking an older run.
    const commit = store.commit.bind(store)
    const racing = finishAgentRun(createHeldRun('task-1', 'laptop-3'), 'paused', 'agent', new Date())
    store.commit = async (items, fenceItemCount) => {
      store.seed(racing)
      store.commit = commit
      return commit(items, fenceItemCount)
    }
    await expect(resume('raced')).rejects.toMatchObject({ category: 'conflict' })
    const resumed = await resume('linked')
    expect(resumed.resumedFromRun?.runId).toBe(racing.runId)
    expect(await store.getLatestRunId(workspaceId, 'core-team', 'task-1')).toBe(resumed.run.runId)
  })

  test('resumes only after the expected run, starts after it, and fences the caller\'s access at commit', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
      collaboration: createCollaborationStub({
        /**
         * Commits the report's co-writes with the comment.
         *
         * @param input - Comment write.
         * @returns The stored comment.
         */
        async createComment(input) {
          store.applyTransactItems(input.coWrites ?? [])
          const id = deriveAuditedCommentId(input.entityKey, input.auditContext!)
          return {
            id, rootCommentId: id, authorMemberKey: input.actorMemberKey, bodyMarkdown: input.bodyMarkdown, version: 1,
            mentionMemberKeys: [], reactions: [], acceptedResolutions: [],
            createdAt: input.auditContext!.occurredAt, updatedAt: input.auditContext!.occurredAt,
          }
        },
      }),
    })
    const offered = finishAgentRun(createHeldRun('task-1', 'laptop-1'), 'paused', 'agent', new Date())
    // The run that came after the offered one started on a server whose clock is ahead of this one.
    const ahead = new Date(Date.now() + 60_000).toISOString()
    const later = finishAgentRun({ ...createHeldRun('task-1', 'laptop-3'), startedAt: ahead }, 'failed', 'agent', new Date())
    store.seed(offered)
    store.seed(later)
    /**
     * Resumes the Work Item as another instance.
     *
     * @param key - Idempotency key.
     * @param expectedPreviousRunId - Run the agent expects to resume from.
     * @returns The resume response.
     */
    const resume = (key: string, expectedPreviousRunId?: string) => runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      {
        expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2'),
        ...(expectedPreviousRunId === undefined ? {} : { expectedPreviousRunId }),
      },
      { requestId: 'resume', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // A run that finished just after its claim was read does not make the resume fail.
    const getClaim = store.getClaim.bind(store)
    store.getClaim = async () => {
      store.getClaim = getClaim
      return { workItemId: 'task-1', runId: later.runId, instanceIdHash: later.instanceIdHash, assigneeUserId: later.assigneeUserId }
    }
    await expect(resume('released', offered.runId)).rejects.toMatchObject({ category: 'conflict', message: expect.stringContaining('Another run came after') })
    // An offer of the paused run does not resume after the failed run that came later.
    await expect(resume('offered', offered.runId)).rejects.toMatchObject({ category: 'conflict', message: expect.stringContaining('Another run came after') })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
    /**
     * Makes the next claim read return a claim that still names the finished later run, as a read
     * just before that run's finish removed its claim would.
     */
    const readStaleClaimOnce = () => {
      const getClaim = store.getClaim.bind(store)
      store.getClaim = async () => {
        store.getClaim = getClaim
        return { workItemId: 'task-1', runId: later.runId, instanceIdHash: later.instanceIdHash, assigneeUserId: later.assigneeUserId }
      }
    }
    // A claim put that fails because another request claimed the Work Item, whose run then finished,
    // asks the caller to reload instead of reporting inconsistent data.
    const commit = store.commit.bind(store)
    store.commit = async () => {
      store.commit = commit
      readStaleClaimOnce()
      throw createAgentRunNotActiveError()
    }
    await expect(resume('claim-lost', later.runId)).rejects.toMatchObject({
      category: 'conflict', message: expect.stringContaining('claim changed during the request'),
    })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
    const committed: unknown[][] = []
    store.commit = async (items, fenceItemCount) => {
      committed.push([...items])
      return commit(items, fenceItemCount)
    }
    // A claim read just before the holding run finished does not stop the resume.
    readStaleClaimOnce()
    const resumed = await resume('expected', later.runId)
    // The commit fails if the caller's membership or Team and Project access changed since authorization.
    expect(committed[0]).toContainEqual({ ConditionCheck: expect.objectContaining({
      Key: { workspaceId, recordKey: 'MEMBER#demo@example.com' },
    }) })
    expect(committed[0]).toContainEqual({ ConditionCheck: expect.objectContaining({
      Key: { workspaceId: `FENCE#${workspaceId}`, recordKey: 'META' },
    }) })
    // Only the history position moves after the earlier run: heartbeats and reports keep this server's clock.
    expect(Date.parse(resumed.run.lastHeartbeatAt)).toBeLessThanOrEqual(Date.now())
    await runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', resumed.run.runId, hashAgentInstanceId('laptop-2')))
    const reported = await runWithTestAppDependencies(() => service.report(
      credential, 'core-team', resumed.run.runId, readReportAgentRunRequest({ instanceId: 'laptop-2', kind: 'progress', message: 'Resumed' }),
      { requestId: 'report', idempotencyKey: 'report-after-resume' },
      { credentialId: 'agent-key', idempotencyKey: 'report-after-resume', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    expect(reported.run).toMatchObject({ reportCount: 1, state: 'active' })
    expect(resumed.resumedFromRun?.runId).toBe(later.runId)
    expect(Date.parse(resumed.run.startedAt)).toBeGreaterThan(Date.parse(ahead))
    const history = await store.listWorkItemRuns(workspaceId, 'core-team', 'task-1', undefined, 3)
    expect(history.runs.map((run) => run.runId)).toEqual([resumed.run.runId, later.runId, offered.runId])
  })

  test('does not take over a run on a Work Item that is no longer started', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'unstarted' })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const stalled = { ...createHeldRun('task-1', 'laptop-1'), leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }
    store.seed(stalled)
    const service = createCanonicalPublicAgentRunService()
    await expect(runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', stalled.runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'take-over', idempotencyKey: 'not-started' },
      { credentialId: 'agent-key', idempotencyKey: 'not-started', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'invalid_transition' })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toMatchObject({ runId: stalled.runId })
  })

  test('does not take over a run that renewed its lease or belongs to another member', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const live = createHeldRun('task-1', 'laptop-1')
    store.seed(live)
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Takes over a run as another instance.
     *
     * @param runId - Run to take over.
     * @param key - Idempotency key.
     * @returns The take over response.
     */
    const takeOver = (runId: string, key: string) => runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'take-over', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    await expect(takeOver(live.runId, 'live')).rejects.toMatchObject({ reason: 'agent_run_conflict' })

    // A heartbeat that lands before the take over commits keeps the run.
    store.state.runs.set(`${workspaceId}|core-team|${live.runId}`, { ...live, leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() })
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.state.runs.set(`${workspaceId}|core-team|${live.runId}`, { ...live, leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() })
      return commit(items, fenceItemCount)
    }
    await expect(takeOver(live.runId, 'renewed')).rejects.toMatchObject({ reason: 'agent_run_conflict' })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toMatchObject({ runId: live.runId })
    store.commit = commit

    const foreign = { ...createHeldRun('task-1', 'laptop-9'), assigneeUserId: 'sato@example.com', leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }
    store.state.claims.clear()
    store.seed(foreign)
    await expect(takeOver(foreign.runId, 'foreign')).rejects.toMatchObject({ reason: 'agent_run_forbidden' })
  })

  test('re-reads a take over whose run closed first, and refuses a claim held by another instance', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const stalled = { ...createHeldRun('task-1', 'laptop-1'), leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }
    const runKey = `${workspaceId}|core-team|${stalled.runId}`
    const claimKey = `${workspaceId}|core-team|task-1`
    store.seed(stalled)
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
    })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Takes over the stalled run as another instance.
     *
     * @param key - Idempotency key.
     * @returns The take over response.
     */
    const takeOver = (key: string) => runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', stalled.runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'take-over', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))

    // The run finishes between the run read and the claim read.
    const getClaim = store.getClaim.bind(store)
    store.getClaim = async (directoryId, teamId, workItemId) => {
      store.state.runs.set(runKey, finishAgentRun(stalled, 'completed', 'agent', new Date()))
      store.state.claims.delete(claimKey)
      return getClaim(directoryId, teamId, workItemId)
    }
    await expect(takeOver('finished-first')).rejects.toMatchObject({ reason: 'agent_run_not_active' })
    store.getClaim = getClaim

    // A claim that names the run but another instance or member is not the run's to give away.
    store.state.claims.clear()
    store.seed(stalled)
    const claim = store.state.claims.get(claimKey)
    if (!claim) throw new Error('The stalled run must hold its claim.')
    store.state.claims.set(claimKey, { ...claim, instanceIdHash: hashAgentInstanceId('laptop-9') })
    await expect(takeOver('other-instance')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    store.state.claims.set(claimKey, { ...claim, assigneeUserId: 'sato@example.com' })
    await expect(takeOver('other-member')).rejects.toMatchObject({ category: 'temporarily_unavailable' })

    // The transaction checks the whole holder too, when the claim changes after the precheck.
    store.state.claims.set(claimKey, claim)
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.state.claims.set(claimKey, { ...claim, instanceIdHash: hashAgentInstanceId('laptop-9') })
      return commit(items, fenceItemCount)
    }
    await expect(takeOver('changed-claim')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    store.commit = commit
    expect(store.state.runs.get(runKey)).toMatchObject({ state: 'active' })
  })

  test('refuses heartbeats and finishes on another member run', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const foreign = { ...createHeldRun('task-1'), assigneeUserId: 'sato@example.com' }
    store.seed(foreign)
    const service = createCanonicalPublicAgentRunService()
    await expect(runWithTestAppDependencies(() => service.heartbeat(credential, 'core-team', foreign.runId, foreign.instanceIdHash)))
      .rejects.toMatchObject({ reason: 'agent_run_forbidden' })
  })
})

describe('Agent Run reports', () => {
  /**
   * Prepares a started Work Item held by a run, a receipt writer, and a comment writer that commits
   * the report's co-writes against the in-memory store the way the real transaction does.
   *
   * @param beforeCommit - Runs before the co-writes apply, to simulate a concurrent write.
   * @param assigneeUserId - Current assignee of the Work Item; the run's member by default.
   * @returns Store, held run, recorded comment writes, and a report call.
   */
  function configureReport(beforeCommit?: () => void, assigneeUserId?: string) {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', ...(assigneeUserId ? { assigneeUserId } : {}) })
    const held = createHeldRun('task-1', 'laptop-1')
    store.seed(held)
    const comments: Parameters<CollaborationClient['createComment']>[0][] = []
    setTestAppDependencies({
      transactions: {
        /**
         * Returns a receipt write for the transaction.
         *
         * @returns The receipt write.
         */
        async prepareIdempotencyCompletionTransactWrite() {
          return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
        },
      },
      collaboration: createCollaborationStub({
        /**
         * Commits the co-writes with the comment, failing like the real writer on a cancelled condition.
         *
         * @param input - Comment write.
         * @returns The stored comment.
         */
        async createComment(input) {
          if (!input.auditContext) throw new Error('A report comment must be audited.')
          beforeCommit?.()
          try {
            store.applyTransactItems(input.coWrites ?? [])
          } catch (error) {
            if (error instanceof InMemoryTransactionCanceledError) {
              throw new CollaborationError(409, 'CollaborationConflict', 'Collaboration mutation conflicted.')
            }
            throw error
          }
          comments.push(input)
          const id = deriveAuditedCommentId(input.entityKey, input.auditContext)
          return {
            id, rootCommentId: id, authorMemberKey: input.actorMemberKey, bodyMarkdown: input.bodyMarkdown, version: 1,
            mentionMemberKeys: [], reactions: [], acceptedResolutions: [],
            createdAt: input.auditContext.occurredAt, updatedAt: input.auditContext.occurredAt,
          }
        },
      }),
    })
    const service = createCanonicalPublicAgentRunService()
    /**
     * Reports on the held run.
     *
     * @param body - Raw report body.
     * @param key - Idempotency key.
     * @returns The report response.
     */
    const report = (body: Record<string, unknown>, key: string) => runWithTestAppDependencies(() => service.report(
      credential, 'core-team', held.runId, readReportAgentRunRequest({ instanceId: 'laptop-1', ...body }),
      { requestId: 'report', idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    return { store, held, comments, report, service, projectOptions }
  }

  test('saves a numbered report with its labelled comment and renews the lease in one transaction', async () => {
    const { store, held, comments, report } = configureReport()
    const first = await report({
      kind: 'verification', message: 'Tests passed',
      verifications: [{ command: 'bun run server:test', status: 'passed' }],
      artifacts: [{ type: 'pull-request', url: 'https://github.com/example/repo/pull/1', label: 'PR 1' }],
      changedFileCount: 4,
    }, 'report-1')
    expect(first).toMatchObject({
      report: {
        runId: held.runId, workItemId: 'task-1', sequence: 1, kind: 'verification', changedFileCount: 4,
        verifications: [{ command: 'bun run server:test', status: 'passed' }],
        artifacts: [{ type: 'pull-request', url: 'https://github.com/example/repo/pull/1', label: 'PR 1' }],
      },
      comment: { body: '[Codex]\n\nTests passed', actorUserId: 'demo@example.com' },
      run: { reportCount: 1, state: 'active' },
    })
    expect(first.report.commentId).toBe(first.comment.id)
    expect(comments[0]?.bodyMarkdown).toBe('[Codex]\n\nTests passed')
    expect(comments[0]?.coWrites?.some((item) => item.Put?.TableName === 'DeveloperPlatformTable')).toBe(true)
    const stored = store.state.runs.get(`${workspaceId}|core-team|${held.runId}`)
    expect(stored).toMatchObject({ reportCount: 1, lastReportKind: 'verification' })
    expect(Date.parse(stored?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.parse(held.leaseExpiresAt))
    // The agent's instance ID never reaches the audit record of the request.
    expect(JSON.stringify(comments[0]?.auditContext)).not.toContain('laptop-1')

    const second = await report({ kind: 'blocker', message: 'Need a decision' }, 'report-2')
    expect(second.report).toMatchObject({ sequence: 2, kind: 'blocker', verifications: [], artifacts: [] })
    expect(store.state.reports.size).toBe(2)
  })

  test('notifies the assignee of blocker and handoff reports only when the Team turned it on', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      /**
       * Reads the notification candidates of the Agent Run audit event in a write set.
       *
       * @param items - Writes committed together.
       * @returns The candidates, or undefined when the event carries none.
       */
      const candidatesOf = (items: readonly { Put?: { Item?: Record<string, unknown> } }[] | undefined) => {
        const event = items?.find((item) => item.Put?.Item?.eventType === 'agent-run.reported')?.Put?.Item
        const metadata = event?.metadata
        return typeof metadata === 'object' && metadata !== null && 'notificationCandidates' in metadata
          ? metadata.notificationCandidates
          : undefined
      }
      const { store, comments, report } = configureReport()
      await report({ kind: 'blocker', message: 'Need a decision' }, 'report-off')
      // The setting is off by default.
      expect(comments[0]?.coWrites?.some((item) => item.Put?.Item?.eventType === 'agent-run.reported')).toBe(true)
      expect(candidatesOf(comments[0]?.coWrites)).toBeUndefined()

      store.state.settings.set(`${workspaceId}|core-team`, { ...createDefaultAgentSettings('core-team'), notifyAssigneeOfRunEvents: true })
      await report({ kind: 'blocker', message: 'Need a decision' }, 'report-blocker')
      await report({ kind: 'handoff', message: 'Over to you' }, 'report-handoff')
      await report({ kind: 'progress', message: 'Halfway' }, 'report-progress')
      expect(candidatesOf(comments[1]?.coWrites)).toEqual([{ memberKey: 'demo@example.com', reason: 'agent-run-blocker' }])
      expect(candidatesOf(comments[2]?.coWrites)).toEqual([{ memberKey: 'demo@example.com', reason: 'agent-run-handoff' }])
      expect(candidatesOf(comments[3]?.coWrites)).toBeUndefined()
      // The event never carries the instance ID or its hash.
      const event = JSON.stringify(comments[1]?.coWrites?.find((item) => item.Put?.Item?.eventType === 'agent-run.reported'))
      expect(event).not.toContain('laptop-1')
      expect(event).not.toContain(hashAgentInstanceId('laptop-1'))
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('reports verification results and artifacts on a run that resumed a paused run', async () => {
    const { store, held, service } = configureReport()
    /**
     * Mutation identifiers for one request.
     *
     * @param key - Idempotency key.
     * @returns Context and reservation token.
     */
    const ids = (key: string) => [
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ] as const
    await runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'paused', instanceIdHash: hashAgentInstanceId('laptop-1') }, ...ids('pause'),
    ))
    const resumed = await runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') }, ...ids('resume'),
    ))
    expect(resumed.resumedFromRun).toMatchObject({ runId: held.runId, outcome: 'paused' })
    const reported = await runWithTestAppDependencies(() => service.report(
      credential, 'core-team', resumed.run.runId, readReportAgentRunRequest({
        instanceId: 'laptop-2', kind: 'verification', message: 'Review comments fixed',
        verifications: [{ command: 'bun run server:test', status: 'passed' }],
        artifacts: [{ type: 'pull-request', url: 'https://github.com/example/repo/pull/2', label: 'PR 2' }],
      }), ...ids('report-after-resume'),
    ))
    expect(reported).toMatchObject({
      report: {
        runId: resumed.run.runId, sequence: 1,
        verifications: [{ command: 'bun run server:test', status: 'passed' }],
        artifacts: [{ type: 'pull-request', url: 'https://github.com/example/repo/pull/2', label: 'PR 2' }],
      },
      run: { runId: resumed.run.runId, reportCount: 1, state: 'active' },
    })
    expect(store.state.runs.get(`${workspaceId}|core-team|${resumed.run.runId}`)).toMatchObject({ resumedFromRunId: held.runId })
  })

  test('refuses reports from another instance, after the run closed, or after a reassignment', async () => {
    const { store, held, comments, service } = configureReport()
    await expect(runWithTestAppDependencies(() => service.report(
      credential, 'core-team', held.runId, readReportAgentRunRequest({ instanceId: 'laptop-2', message: 'Not mine' }),
      { requestId: 'report', idempotencyKey: 'other' },
      { credentialId: 'agent-key', idempotencyKey: 'other', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'agent_run_conflict', pointer: '/instanceId' })
    store.applyTransactItems(store.createCloseItems(finishAgentRun(held, 'released', 'sato@example.com', new Date())))
    await expect(runWithTestAppDependencies(() => service.report(
      credential, 'core-team', held.runId, readReportAgentRunRequest({ instanceId: 'laptop-1', message: 'Late' }),
      { requestId: 'report', idempotencyKey: 'late' },
      { credentialId: 'agent-key', idempotencyKey: 'late', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'agent_run_not_active' })
    expect(comments).toHaveLength(0)

    const scoped = configureReport()
    await expect(runWithTestAppDependencies(() => scoped.service.report(
      credential, 'core-team', scoped.held.runId, readReportAgentRunRequest({ instanceId: 'laptop-1', message: 'Moved' }),
      { requestId: 'report', idempotencyKey: 'moved' },
      { credentialId: 'agent-key', idempotencyKey: 'moved', requestFingerprint: 'fp', reservationId: 'reservation' },
      'another-project',
    ))).rejects.toMatchObject({ category: 'forbidden' })
    await expect(runWithTestAppDependencies(() => scoped.service.authorizeReport(
      credential, 'core-team', scoped.held.runId, scoped.held.instanceIdHash, 'another-project',
    ))).rejects.toMatchObject({ category: 'forbidden' })
    expect(scoped.comments).toHaveLength(0)

    const reassigned = configureReport(undefined, 'sato@example.com')
    await expect(reassigned.report({ message: 'Still mine?' }, 'reassigned')).rejects.toMatchObject({ reason: 'agent_run_forbidden' })
  })

  test('classifies a concurrent report or close that wins the transaction', async () => {
    let interfere: (() => void) | undefined
    const { store, held, report } = configureReport(() => interfere?.())
    const runKey = `${workspaceId}|core-team|${held.runId}`
    interfere = () => {
      const current = store.state.runs.get(runKey)
      if (current) store.state.runs.set(runKey, { ...current, reportCount: current.reportCount + 1 })
    }
    // Retrying with the same key renumbers the report after the one that won.
    await expect(report({ message: 'Raced' }, 'raced')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    // A heartbeat that commits after the report read its time keeps its later lease; the retry reports from a later time.
    interfere = () => {
      const current = store.state.runs.get(runKey)
      if (current) store.state.runs.set(runKey, { ...current, lastHeartbeatAt: new Date(Date.now() + 60_000).toISOString() })
    }
    await expect(report({ message: 'Behind a heartbeat' }, 'heartbeat')).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    interfere = () => {
      const current = store.state.runs.get(runKey)
      if (current) store.applyTransactItems(store.createCloseItems(finishAgentRun(current, 'released', 'sato@example.com', new Date())))
    }
    await expect(report({ message: 'Closed' }, 'closed')).rejects.toMatchObject({ reason: 'agent_run_not_active' })
  })

  test('reports a reassignment that wins the transaction as forbidden', async () => {
    let interfere: (() => void) | undefined
    const { report, projectOptions } = configureReport(() => interfere?.())
    interfere = () => {
      projectOptions.detailAssigneeUserId = 'sato@example.com'
      throw new CollaborationError(409, 'CollaborationConflict', 'Collaboration mutation conflicted.')
    }
    await expect(report({ message: 'Reassigned meanwhile' }, 'reassigned')).rejects.toMatchObject({ reason: 'agent_run_forbidden' })
  })

  test('rebuilds a finish that a concurrent report overtakes so its response matches the closed row', async () => {
    const { store, held, report, service } = configureReport()
    let interfere: (() => Promise<unknown>) | undefined
    const commit = store.commit.bind(store)
    const attempts: unknown[][] = []
    store.commit = async (items, fenceItemCount) => {
      attempts.push([...items])
      const pending = interfere
      interfere = undefined
      await pending?.()
      return commit(items, fenceItemCount)
    }
    interfere = () => report({ message: 'Just before finishing' }, 'overtaking')
    const finished = await runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'completed', instanceIdHash: held.instanceIdHash },
      { requestId: 'finish', idempotencyKey: 'finish-overtaken' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-overtaken', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    const stored = store.state.runs.get(`${workspaceId}|core-team|${held.runId}`)
    expect(stored).toMatchObject({ state: 'finished', outcome: 'completed', reportCount: 1 })
    expect(finished).toMatchObject({ state: 'finished', reportCount: 1, lastHeartbeatAt: stored?.lastHeartbeatAt, leaseExpiresAt: stored?.leaseExpiresAt })
    expect(attempts).toHaveLength(2)
    expect(JSON.stringify(attempts[0])).toContain('#reportCount = :reportCount AND #lastHeartbeatAt = :lastHeartbeatAt')
  })

  test('reports a finish that keeps losing to the run\'s progress as retryable and leaves the run active', async () => {
    const { store, held, service } = configureReport()
    const runKey = `${workspaceId}|core-team|${held.runId}`
    const commit = store.commit.bind(store)
    let beats = 0
    store.commit = async (items, fenceItemCount) => {
      const current = store.state.runs.get(runKey)
      beats += 1
      if (current) store.state.runs.set(runKey, { ...current, lastHeartbeatAt: new Date(Date.now() + beats * 1_000).toISOString() })
      return commit(items, fenceItemCount)
    }
    await expect(runWithTestAppDependencies(() => service.finish(
      credential, 'core-team', held.runId, { outcome: 'completed', instanceIdHash: held.instanceIdHash },
      { requestId: 'finish', idempotencyKey: 'finish-starved' },
      { credentialId: 'agent-key', idempotencyKey: 'finish-starved', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ category: 'temporarily_unavailable' })
    expect(beats).toBe(3)
    expect(store.state.runs.get(runKey)).toMatchObject({ state: 'active' })
  })

  test('marks the Work Item once a report finds its AI cost reached the limit, without stopping the run (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store, held, report, service, projectOptions } = configureReport()
      projectOptions.projectMembers = { refero: [{ id: 'pm@example.com', role: 'manager' }] }
      const usage = new InMemoryAgentRunUsageStore()
      setTestAppDependencies({ agentRunUsage: usage })
      await usage.recordBatch(workspaceId, held.assigneeUserId, 'spent', [createUsageBucket(held, 5_000_000)])
      // Run event notifications are off, yet a reached limit is still told.
      limitTeamCost(store, 5_000_000, { notifyAssigneeOfRunEvents: false })
      const announcements = captureCostLimitAnnouncements(store)
      expect(await report({ message: 'Tests pass' }, 'report-at-limit')).toMatchObject({ run: { state: 'active' } })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
      expect((await runWithTestAppDependencies(() => service.getContext(credential, 'core-team'))).costLimitedWorkItemIds)
        .toEqual(['task-1'])
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({
        eventType: 'agent-run.cost-limit-reached',
        metadata: {
          issueId: 'task-1',
          notificationCandidates: [
            { memberKey: 'demo@example.com', reason: 'agent-run-cost-limit' },
            { memberKey: 'pm@example.com', reason: 'agent-run-cost-limit' },
          ],
        },
      })
      // The next report finds the mark in place and tells nobody again.
      await report({ message: 'Still going' }, 'report-after-limit')
      expect(announcements).toHaveLength(1)
    })
  })

  test('keeps a committed report when the cost cannot be read afterwards (ADR 0149)', async () => {
    const { store, report } = configureReport()
    const usage = new InMemoryAgentRunUsageStore()
    /**
     * Fails while the first page is fetched, like an unavailable usage table, rather than when the
     * iterator is made, which is how the store's own pages fail.
     *
     * @yields Nothing; the first page fetch throws.
     */
    usage.readMemberCostPages = async function* () {
      // Nothing is served: the body runs when the first page is fetched, and fails there.
      yield* []
      throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' })
    }
    setTestAppDependencies({ agentRunUsage: usage })
    limitTeamCost(store, 5_000_000)
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      expect(await report({ message: 'Tests pass' }, 'report-unread-cost')).toMatchObject({ report: { sequence: 1 } })
    } finally {
      console.warn = originalWarn
    }
    // The report has committed, so the failed read is only logged, without any amount, and no mark is placed.
    expect(warnings.flat()).toContain('The Work Item AI cost limit could not be checked after an Agent Run report.')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('warns instead of failing when the settings read of a report\'s cost check throws at once (ADR 0149)', async () => {
    const { store } = configureReport()
    limitTeamCost(store, 5_000_000)
    /**
     * Fails before it ever returns a promise, as a reader that validates its arguments would.
     *
     * @returns Never; always throws.
     */
    const readSettings = (): never => {
      throw new Error('The Team Agent settings could not be read.')
    }
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      // The reader is called inside the check's promise chain, so a throw of this kind takes the same
      // warning path as a rejection instead of escaping and failing the committed report.
      await runWithTestAppDependencies(() => checkWorkItemAgentCostLimitAfterReport(
        workspaceId, 'core-team',
        { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }, readSettings,
      ))
    } finally {
      console.warn = originalWarn
    }
    expect(warnings.flat()).toContain('The Work Item AI cost limit could not be checked after an Agent Run report.')
    expect(warnings.flat()).not.toContain('The Work Item AI cost limit check after an Agent Run report ran past its deadline.')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  /**
   * Fails the cost check of the next report alone, as an unavailable usage table does, and serves the
   * usage of every check after it. The report itself still commits: only the check that follows it is
   * lost, which is what leaves a Work Item over its limit unmarked.
   *
   * @param usage - Usage store the check reads.
   */
  function failNextCostRead(usage: InMemoryAgentRunUsageStore) {
    const readPages = usage.readMemberCostPages.bind(usage)
    let failing = true
    usage.readMemberCostPages = (...args: Parameters<typeof readPages>) => {
      if (!failing) return readPages(...args)
      failing = false
      /**
       * Fails while the first page is fetched, which is how the store's own pages fail.
       *
       * @yields Nothing; the first page fetch throws.
       */
      const failingPages = async function* () {
        yield* []
        throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' })
      }
      return failingPages()
    }
  }

  test('checks the cost again when a report of a still active run replays, and not once the run finished (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store, held, report, service } = configureReport()
      const usage = new InMemoryAgentRunUsageStore()
      setTestAppDependencies({ agentRunUsage: usage })
      await usage.recordBatch(workspaceId, held.assigneeUserId, 'spent', [createUsageBucket(held, 5_000_000)])
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      // The report is saved and only its cost check fails, which is what leaves the Work Item over its
      // limit unmarked: the mark is placed by the next send of the same report, if there is one.
      failNextCostRead(usage)
      expect(await report({ message: 'Tests pass' }, 'report-replay')).toMatchObject({ report: { sequence: 1 } })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      expect(store.state.reports.size).toBe(1)
      expect(announcements).toHaveLength(0)

      // The run closed before the sender sent the report again, so no new report can follow it and the
      // replay of the saved response checks nothing. The replay saves no second report either, and tells
      // nobody.
      store.seed(finishAgentRun(held, 'paused', 'agent', new Date()))
      await runWithTestAppDependencies(() => service.authorizeReport(credential, 'core-team', held.runId, held.instanceIdHash))
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      expect(store.state.reports.size).toBe(1)
      expect(announcements).toHaveLength(0)

      // The run is active again, so the sender could still send a new report, and the replay of the same
      // report places the mark the lost check did not and tells the assignee once.
      store.seed(held)
      await runWithTestAppDependencies(() => service.authorizeReport(credential, 'core-team', held.runId, held.instanceIdHash))
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
      expect(store.state.reports.size).toBe(1)
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({
        eventType: 'agent-run.cost-limit-reached',
        metadata: { issueId: 'task-1', notificationCandidates: [{ memberKey: 'demo@example.com', reason: 'agent-run-cost-limit' }] },
      })

      // A further replay finds the mark already in effect, so nobody is told of it a second time.
      await runWithTestAppDependencies(() => service.authorizeReport(credential, 'core-team', held.runId, held.instanceIdHash))
      expect(announcements).toHaveLength(1)
    })
  })

  test('replays a report for a caller who could not send a new one, and marks nothing with it (ADR 0149)', async () => {
    const { store, held, report, service, projectOptions } = configureReport()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage })
    await usage.recordBatch(workspaceId, held.assigneeUserId, 'spent', [createUsageBucket(held, 5_000_000)])
    limitTeamCost(store, 5_000_000)
    failNextCostRead(usage)
    expect(await report({ message: 'Tests pass' }, 'report-reassigned')).toMatchObject({ report: { sequence: 1 } })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // The Work Item was reassigned while the run stayed active, so a new report of it is refused. The
    // stored response of the report that was sent is still replayed, and changes nothing.
    projectOptions.detailAssigneeUserId = 'other@example.com'
    await runWithTestAppDependencies(() => service.authorizeReport(credential, 'core-team', held.runId, held.instanceIdHash))
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    expect(store.state.reports.size).toBe(1)

    // Once the Work Item is the caller's again, a new report would be taken, so the same replay checks
    // the cost and places the mark.
    projectOptions.detailAssigneeUserId = held.assigneeUserId
    await runWithTestAppDependencies(() => service.authorizeReport(credential, 'core-team', held.runId, held.instanceIdHash))
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
    expect(store.state.reports.size).toBe(1)
  })

  test('replays a report of a run whose Work Item was replaced under its ID, and marks the successor with nothing (ADR 0149)', async () => {
    const { store, held, report, service, projectOptions } = configureReport()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage })
    limitTeamCost(store, 5_000_000)
    // The run's own Work Item spent nothing, so the report's own check places no mark.
    expect(await report({ message: 'Tests pass' }, 'report-replaced-work-item')).toMatchObject({ report: { sequence: 1 } })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // The Work Item was deleted and created again under the same ID after the replay read the run, in the
    // same millisecond, so only the key tells the two creations apart. The successor is assigned to the
    // same member and has a finished run of its own whose usage reaches the limit.
    const successorKey = 'CORE-2'
    const successor: WorkItemGeneration = { createdAt: workItemCreatedAt, key: successorKey }
    projectOptions.detailKeys = { 'task-1': successorKey }
    const successorRun = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration: successor,
      assigneeUserId: held.assigneeUserId,
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-9',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: new Date(Date.now() - 40 * 60_000),
    }), 'paused', 'agent', new Date(Date.now() - 30 * 60_000))
    store.seed(successorRun)
    await usage.recordBatch(workspaceId, successorRun.assigneeUserId, 'successor', [createUsageBucket(successorRun, 5_000_000)])

    // The replay returns the stored response of the report that was sent, and leaves the successor's
    // admission state alone: the run it reports on is the deleted Work Item's, not this one's.
    await runWithTestAppDependencies(() => service.authorizeReport(credential, 'core-team', held.runId, held.instanceIdHash))
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    expect(store.state.reports.size).toBe(1)

    // The successor's own cost still reaches the limit, so its own check marks it.
    const settings = await store.getSettings(workspaceId, 'core-team')
    expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: successor, projectId: 'refero', assigneeUserId: held.assigneeUserId },
      settings, new Date(),
    ))).check).toBe('newly-reached')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration: successor })
  })

  test('stops waiting for a report\'s cost check at its deadline and reads no page after it (ADR 0149)', async () => {
    const { store, held } = configureReport()
    const usage = new InMemoryAgentRunUsageStore()
    let pagesAsked = 0
    /**
     * Serves pages that each leave more to read, every page after the first answering only after the
     * deadline, like a slow usage read.
     *
     * @yields Pages of a small cost.
     */
    usage.readMemberCostPages = async function* () {
      const bucketStart = formatUsageBucketStart(Date.parse(held.startedAt))
      for (;;) {
        pagesAsked += 1
        if (pagesAsked > 1) await new Promise((resolve) => setTimeout(resolve, 1_000))
        yield {
          costMicroUsd: 1,
          resumeFrom: {
            bucketStart, costBeforeMicroUsd: 0,
            recordKey: agentUsageRecordKey({ bucketStart, instanceIdHash: held.instanceIdHash, model: 'claude-sonnet-5-5' }),
          },
        }
      }
    }
    setTestAppDependencies({ agentRunUsage: usage })
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const startedAt = Date.now()
    await runWithTestAppDependencies(() => checkWorkItemAgentCostLimitAfterReport(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: held.assigneeUserId }, async () => settings, 30,
    ))
    expect(Date.now() - startedAt).toBeLessThan(800)
    // The page that was asked for before the deadline still arrives, and no page is asked for after it.
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    expect(pagesAsked).toBe(2)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('logs only the deadline, never a failure, when a read of a report\'s cost check hangs until it is given up (ADR 0149)', async () => {
    const { store, held } = configureReport()
    let deadline: AbortSignal | undefined
    /**
     * Answers nothing until the check's deadline gives the listing up, like a run history query that
     * the SDK aborts while it is in flight.
     *
     * @param args - Scope, cursor, page size, and the deadline of the listing.
     * @returns Never; it rejects with the deadline's own reason.
     */
    store.listWorkItemRuns = async (...args: Parameters<typeof store.listWorkItemRuns>) => {
      deadline = args[5]
      return await hangUntilAborted(args[5])
    }
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      await runWithTestAppDependencies(() => checkWorkItemAgentCostLimitAfterReport(
        workspaceId, 'core-team',
        { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: held.assigneeUserId },
        async () => settings, 30,
      ))
      // The check ends at the deadline with the listing given up, so a failure logged after the wait
      // would still be caught here.
      await new Promise((resolve) => setTimeout(resolve, 50))
    } finally {
      console.warn = originalWarn
    }
    expect(warnings.flat()).toContain('The Work Item AI cost limit check after an Agent Run report ran past its deadline.')
    // A read the deadline stopped is not a failure of the check, so the report logs no failure for it.
    expect(warnings.flat()).not.toContain('The Work Item AI cost limit could not be checked after an Agent Run report.')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    // The deadline aborts with a plain AbortError. A TimeoutError reason, as `AbortSignal.timeout`
    // gives, is carried as the cause of the SDK's abort error and read as a transient failure, so each
    // read the deadline gave up would be retried and would spend the retry quota the document client
    // shares across the Lambda container.
    const reason = deadline?.reason
    expect(reason instanceof Error ? reason.name : '').toBe('AbortError')
  })

  test('saves how far a report\'s cost check read when the page budget stops it, without marking or failing the report (ADR 0149)', async () => {
    const { store, held: fresh, report } = configureReport()
    // An hour of usage, so its pages are older than the margin a checkpoint keeps from new usage.
    const held = { ...fresh, startedAt: new Date(Date.now() - 3_600_000).toISOString() }
    store.seed(held)
    const { queries } = serveUsagePages([{ run: held, pageCosts: Array.from({ length: WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 2 }, () => 1) }])
    limitTeamCost(store, 5_000_000)
    expect(await report({ message: 'Tests pass' }, 'report-counting')).toMatchObject({ report: { sequence: 1 }, run: { state: 'active' } })
    expect(queries).toHaveLength(1 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    expect(await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: 1, runs: [{ runId: held.runId }] })
  })
})

describe('Web Agent Run routes', () => {
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }

  test('lists a Work Item\'s structured reports newest first for its viewers', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    for (const [sequence, createdAt] of [[1, '2026-10-22T00:00:00.000Z'], [2, '2026-10-22T00:05:00.000Z']] as const) {
      store.state.reports.set(`${workspaceId}|core-team|${held.runId}|${sequence}`, {
        schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence,
        kind: sequence === 1 ? 'verification' : 'handoff', commentId: `cmt_${sequence}`,
        verifications: [], artifacts: [{ type: 'url', url: 'https://example.test/log' }], createdAt, createdBy: 'demo@example.com',
      })
    }
    const listed = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-run-reports?limit=1', { headers })
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({
      items: [{
        schemaVersion: 1, runId: held.runId, teamId: 'core-team', workItemId: 'task-1', sequence: 2, kind: 'handoff', commentId: 'cmt_2',
        verifications: [], artifacts: [{ type: 'url', url: 'https://example.test/log' }], createdAt: '2026-10-22T00:05:00.000Z',
      }],
      hasMore: true,
    })
    const invalid = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-run-reports?limit=0', { headers })
    expect(invalid.status).toBe(400)
  })

  test('records one answer to a blocker report as the member\'s comment, shows it with the report, and replays a retry', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    store.seed(held)
    for (const [sequence, kind] of [[1, 'progress'], [2, 'blocker']] as const) {
      store.state.reports.set(`${workspaceId}|core-team|${held.runId}|${sequence}`, {
        schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence,
        kind, commentId: `cmt_${sequence}`, verifications: [], artifacts: [],
        createdAt: new Date(Date.UTC(2026, 9, 22, 0, sequence)).toISOString(), createdBy: 'demo@example.com',
      })
    }
    const comments: Parameters<CollaborationClient['createComment']>[0][] = []
    const storedComments = new Map<string, Awaited<ReturnType<CollaborationClient['createComment']>>>()
    let refuseNextComment = false
    setTestAppDependencies({
      collaboration: createCollaborationStub({
        /**
         * Reads a comment the answers wrote.
         *
         * @param input - Comment to read.
         * @returns The comment as it now stands.
         */
        async getCommentSnapshot(input) {
          return storedComments.get(input.commentId)
        },
        /**
         * Commits the answer's co-writes with the comment, failing like the real writer on a cancelled condition.
         *
         * @param input - Comment write.
         * @returns The stored comment.
         */
        async createComment(input) {
          if (!input.auditContext) throw new Error('An answer comment must be audited.')
          if (refuseNextComment) {
            refuseNextComment = false
            throw new CollaborationError(409, 'CollaborationConflict', 'Collaboration mutation conflicted.')
          }
          try {
            store.applyTransactItems(input.coWrites ?? [])
          } catch (error) {
            if (error instanceof InMemoryTransactionCanceledError) {
              throw new CollaborationError(409, 'CollaborationConflict', 'Collaboration mutation conflicted.')
            }
            throw error
          }
          comments.push(input)
          const id = deriveAuditedCommentId(input.entityKey, input.auditContext)
          const comment = {
            id, rootCommentId: id, authorMemberKey: input.actorMemberKey, bodyMarkdown: input.bodyMarkdown, version: 1,
            mentionMemberKeys: [], reactions: [], acceptedResolutions: [],
            createdAt: input.auditContext.occurredAt, updatedAt: input.auditContext.occurredAt,
          }
          storedComments.set(id, comment)
          return comment
        },
      }),
    })
    const path = `http://localhost/api/teams/core-team/work-items/task-1/agent-runs/${held.runId}/reports`
    /**
     * Answers one report.
     *
     * @param sequence - Report sequence.
     * @param body - Answer text.
     * @param key - Idempotency key.
     * @returns The response.
     */
    const answer = (sequence: number | string, body: unknown, key: string) => app.request(`${path}/${sequence}/answer`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': key }, body: JSON.stringify(body),
    })
    const created = await answer(2, { body: '  Use the staging bucket.\r\n' }, 'answer-1')
    expect(created.status).toBe(201)
    const saved = await created.json()
    expect(saved.report).toMatchObject({ sequence: 2, kind: 'blocker', answer: { body: 'Use the staging bucket.', answeredBy: 'demo@example.com' } })
    expect(saved.report.answer.commentId).toEqual(expect.any(String))
    expect(store.state.reports.get(`${workspaceId}|core-team|${held.runId}|2`)?.answer?.body).toBe('Use the staging bucket.')
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ bodyMarkdown: 'Use the staging bucket.', actorMemberKey: 'demo@example.com' })
    expect(comments[0]?.coWrites?.length).toBeGreaterThanOrEqual(1)

    // The same answer again replays; another answer to the answered report is refused.
    const replay = await answer(2, { body: 'Use the staging bucket.' }, 'answer-2')
    expect(replay.status).toBe(201)
    expect((await replay.json()).report.answer).toEqual(saved.report.answer)
    expect((await answer(2, { body: 'Use production.' }, 'answer-3')).status).toBe(409)

    // Only blocker and handoff reports are questions, and the body is validated.
    expect((await answer(1, { body: 'Not a question.' }, 'answer-4')).status).toBe(409)
    expect((await answer(3, { body: 'Missing.' }, 'answer-5')).status).toBe(404)
    expect((await answer(2, { body: '' }, 'answer-6')).status).toBe(400)
    expect((await answer(2, { body: 'x', extra: true }, 'answer-7')).status).toBe(400)
    expect((await answer('0', { body: 'x' }, 'answer-8')).status).toBe(400)

    const listed = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-run-reports', { headers })
    expect((await listed.json()).items[0]).toMatchObject({ sequence: 2, answer: { body: 'Use the staging bucket.' } })

    // The answer comment carries the answer: an edit changes what the questions show, and a deletion
    // withdraws the answer so the report can be answered again.
    const { listWorkItemQuestions } = createCanonicalPublicAgentRunService()
    if (!listWorkItemQuestions) throw new Error('The Public API service must list questions.')
    /**
     * Lists the Work Item's questions as `get_task` reads them.
     *
     * @returns The questions, newest first.
     */
    const questions = async () => (await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', undefined, 20))).items
    const answerComment = storedComments.get(saved.report.answer.commentId)
    if (!answerComment) throw new Error('The answer comment was not stored.')
    storedComments.set(answerComment.id, { ...answerComment, bodyMarkdown: 'Use the backup bucket.', editedAt: '2026-10-22T01:00:00.000Z' })
    expect((await questions())[0]).toMatchObject({ sequence: 2, answer: { body: 'Use the backup bucket.' } })
    storedComments.set(answerComment.id, { ...answerComment, bodyMarkdown: '', deletedAt: '2026-10-22T02:00:00.000Z' })
    expect((await questions())[0]).toMatchObject({ sequence: 2 })
    expect((await questions())[0]?.answer).toBeUndefined()
    // A failed write of the withdrawn text is not taken for the withdrawn answer.
    refuseNextComment = true
    expect((await answer(2, { body: 'Use the staging bucket.' }, 'answer-10')).status).toBe(409)
    expect((await questions())[0]?.answer).toBeUndefined()
    const again = await answer(2, { body: 'Use production.' }, 'answer-9')
    expect(again.status).toBe(201)
    expect((await again.json()).report.answer).toMatchObject({ body: 'Use production.' })
    expect((await questions())[0]).toMatchObject({ sequence: 2, answer: { body: 'Use production.' } })
  })

  test('refuses an answer from a viewer', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    store.state.reports.set(`${workspaceId}|core-team|${held.runId}|1`, {
      schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence: 1,
      kind: 'handoff', commentId: 'cmt_1', verifications: [], artifacts: [], createdAt: '2026-10-22T00:00:00.000Z', createdBy: 'demo@example.com',
    })
    const response = await app.request(`http://localhost/api/teams/core-team/work-items/task-1/agent-runs/${held.runId}/reports/1/answer`, {
      method: 'POST', headers, body: JSON.stringify({ body: 'Go ahead.' }),
    })
    expect(response.status).toBe(403)
    expect(store.state.reports.get(`${workspaceId}|core-team|${held.runId}|1`)?.answer).toBeUndefined()
  })

  test('refuses an answer to a run of another Work Item and keeps a refused comment\'s status', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = { ...createHeldRun('task-1'), reportCount: 1 }
    store.seed(held)
    store.state.reports.set(`${workspaceId}|core-team|${held.runId}|1`, {
      schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence: 1,
      kind: 'blocker', commentId: 'cmt_1', verifications: [], artifacts: [], createdAt: '2026-10-22T00:00:00.000Z', createdBy: 'demo@example.com',
    })
    setTestAppDependencies({
      collaboration: createCollaborationStub({
        /**
         * Refuses the comment as the real writer does when the caller's access changed.
         *
         * @returns Never.
         */
        async createComment() {
          throw new CollaborationError(403, 'CollaborationAuthorizationChanged', 'Access changed.')
        },
      }),
    })
    /**
     * Answers report 1 of the held run through a Work Item.
     *
     * @param workItemId - Work Item in the path.
     * @returns The response.
     */
    const answer = (workItemId: string) => app.request(
      `http://localhost/api/teams/core-team/work-items/${workItemId}/agent-runs/${held.runId}/reports/1/answer`,
      { method: 'POST', headers, body: JSON.stringify({ body: 'Go ahead.' }) },
    )
    const refused = await answer('task-1')
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'CollaborationAuthorizationChanged' })
    expect(store.state.reports.get(`${workspaceId}|core-team|${held.runId}|1`)?.answer).toBeUndefined()
  })

  test('lets an Enterprise Work Item writer without Team editing answer a report', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = { ...createHeldRun('task-1'), reportCount: 1 }
    store.seed(held)
    store.state.reports.set(`${workspaceId}|core-team|${held.runId}|1`, {
      schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence: 1,
      kind: 'blocker', commentId: 'cmt_1', verifications: [], artifacts: [], createdAt: '2026-10-22T00:00:00.000Z', createdBy: 'demo@example.com',
    })
    const enterpriseIdentity = new InMemoryEnterpriseIdentityClient()
    await enterpriseIdentity.putCustomRole({
      workspaceId, roleId: 'custom:work-item-writer', name: 'Work Item writer', permissions: ['work-items.read', 'work-items.write'],
      guestAssignable: false, revision: 1, createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
    })
    const getSnapshot = enterpriseIdentity.getSnapshot.bind(enterpriseIdentity)
    const assignment: EnterpriseRoleAssignment = {
      workspaceId, assignmentId: 'work-item-writer', principalKind: 'member', principalId: 'demo@example.com',
      roleId: 'custom:work-item-writer', scope: { workspaceId, kind: 'team', targetId: 'core-team' }, source: 'direct',
    }
    enterpriseIdentity.getSnapshot = async (id) => ({ ...(await getSnapshot(id)), roleAssignments: [assignment] })
    setTestAppDependencies({
      enterpriseIdentity,
      collaboration: createCollaborationStub({
        /**
         * Refuses the comment, which shows the request got past route authorization.
         *
         * @returns Never.
         */
        async createComment() {
          throw new CollaborationError(409, 'CommentConflict', 'Stopped after authorization.')
        },
      }),
    })
    const response = await app.request(
      `http://localhost/api/teams/core-team/work-items/task-1/agent-runs/${held.runId}/reports/1/answer`,
      { method: 'POST', headers, body: JSON.stringify({ body: 'Go ahead.' }) },
    )
    // The route asks for `work-items.write`, as a comment does, rather than the generic `teams.write`.
    expect(await response.json()).toMatchObject({ code: 'CommentConflict' })
    expect(response.status).toBe(409)
  })

  test('stops the question list at its byte budget so the MCP client can read it', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const artifacts = Array.from({ length: 20 }, (_, index) => ({
      type: 'url' as const, url: `https://example.test/${index}/${'あ'.repeat(1_990)}`, label: 'l'.repeat(128),
    }))
    for (let sequence = 1; sequence <= 20; sequence += 1) {
      store.state.reports.set(`${workspaceId}|core-team|${held.runId}|${sequence}`, {
        schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence,
        kind: 'blocker', commentId: `cmt_${sequence}`, verifications: [], artifacts,
        createdAt: new Date(Date.UTC(2026, 9, 22, 0, sequence)).toISOString(), createdBy: 'demo@example.com',
      })
    }
    const { listWorkItemQuestions } = createCanonicalPublicAgentRunService()
    if (!listWorkItemQuestions) throw new Error('The Public API service must list questions.')
    const questions = await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', undefined, 20))
    expect(questions.hasMore).toBe(true)
    expect(questions.items[0]?.sequence).toBe(20)
    expect(questions.items.length).toBeLessThan(20)
    expect(Buffer.byteLength(JSON.stringify(questions))).toBeLessThanOrEqual(1_000_100)
    // The continuation starts at the first question left out, so following it reaches every question once.
    const sequences = questions.items.map((item) => item.sequence)
    let continuation = questions.nextContinuation
    for (let page = 0; continuation !== undefined && page < 20; page += 1) {
      const from = continuation
      const next = await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', from, 20))
      sequences.push(...next.items.map((item) => item.sequence))
      expect(next.hasMore).toBe(next.nextContinuation !== undefined)
      continuation = next.nextContinuation
    }
    expect(sequences).toEqual(Array.from({ length: 20 }, (_, index) => 20 - index))
  })

  test('reaches a question older than the reports one question list reads', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    // One blocker, then more progress reports than one list reads.
    for (let sequence = 1; sequence <= 2_001; sequence += 1) {
      store.state.reports.set(`${workspaceId}|core-team|${held.runId}|${sequence}`, {
        schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence,
        kind: sequence === 1 ? 'blocker' : 'progress', commentId: `cmt_${sequence}`, verifications: [], artifacts: [],
        createdAt: new Date(Date.UTC(2026, 9, 22, 0, 0, sequence)).toISOString(), createdBy: 'demo@example.com',
      })
    }
    const { listWorkItemQuestions } = createCanonicalPublicAgentRunService()
    if (!listWorkItemQuestions) throw new Error('The Public API service must list questions.')
    const first = await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', undefined, 20))
    expect(first.items).toEqual([])
    expect(first.hasMore).toBe(true)
    const from = first.nextContinuation
    const older = await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', from, 20))
    expect(older.items.map((item) => [item.sequence, item.kind])).toEqual([[1, 'blocker']])
    expect(older.hasMore).toBe(false)
  })

  test('continues after the last question it returned when newer reports arrive between lists', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    /** Stores one blocker report of the held run. */
    const addBlocker = (sequence: number) => store.state.reports.set(`${workspaceId}|core-team|${held.runId}|${sequence}`, {
      schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence,
      kind: 'blocker', commentId: `cmt_${sequence}`, verifications: [], artifacts: [],
      createdAt: new Date(Date.UTC(2026, 9, 22, 0, 0, sequence)).toISOString(), createdBy: 'demo@example.com',
    })
    for (let sequence = 1; sequence <= 21; sequence += 1) addBlocker(sequence)
    const { listWorkItemQuestions } = createCanonicalPublicAgentRunService()
    if (!listWorkItemQuestions) throw new Error('The Public API service must list questions.')
    const first = await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', undefined, 20))
    expect(first.items.map((item) => item.sequence)).toEqual(Array.from({ length: 20 }, (_, index) => 21 - index))
    // A newer report would shift an offset into the newest page by one.
    addBlocker(22)
    const from = first.nextContinuation
    const second = await runWithTestAppDependencies(() => listWorkItemQuestions(credential, 'core-team', 'task-1', from, 20))
    expect(second.items.map((item) => item.sequence)).toEqual([1])
    expect(second.hasMore).toBe(false)
  })

  test('stops a report page at its byte budget so the response stays within the Lambda limit', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const artifacts = Array.from({ length: 20 }, (_, index) => ({
      type: 'url' as const, url: `https://example.test/${index}/${'a'.repeat(2_000)}`, label: 'l'.repeat(128),
    }))
    const verifications = Array.from({ length: 20 }, () => ({ command: 'c'.repeat(512), status: 'passed' as const, summary: 's'.repeat(512) }))
    for (let sequence = 1; sequence <= 30; sequence += 1) {
      store.state.reports.set(`${workspaceId}|core-team|${held.runId}|${sequence}`, {
        schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1', sequence,
        kind: 'artifact', commentId: `cmt_${sequence}`, verifications, artifacts,
        createdAt: new Date(Date.UTC(2026, 9, 22, 0, sequence)).toISOString(), createdBy: 'demo@example.com',
      })
    }
    const listed = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-run-reports', { headers })
    expect(listed.status).toBe(200)
    const text = await listed.text()
    expect(JSON.parse(text)).toMatchObject({ hasMore: true })
    // The newest report leads the page.
    expect(text.match(/"sequence":(\d+)/)?.[1]).toBe('30')
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_000_100)
    expect(text.match(/"commentId"/g)?.length ?? 0).toBeLessThan(30)
  })

  test('shows the credential and instance that started a run to Team managers only', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'manager' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const managed = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    const [run] = (await managed.json()).items
    expect(run.startedBy).toMatchObject({ credentialId: 'agent-key', instanceIdHash: held.instanceIdHash })
    const board = await app.request('http://localhost/api/teams/core-team/agent-runs', { headers })
    expect(JSON.stringify(await board.json())).toContain(held.instanceIdHash)

    const viewer = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'member' })
    viewer.store.seed(held)
    const listed = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    const text = await listed.text()
    expect(text).not.toContain('startedBy')
    expect(text).not.toContain(held.instanceIdHash)
  })

  test('lists a Work Item history with release permissions and releases an active run', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    expect(history.status).toBe(200)
    expect(await history.json()).toMatchObject({ items: [{ runId: held.runId, canRelease: true, state: 'active' }] })

    const commits: unknown[][] = []
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      commits.push([...items])
      await commit(items, fenceItemCount)
    }
    const released = await app.request(`http://localhost/api/teams/core-team/agent-runs/${held.runId}/release`, { method: 'POST', headers })
    expect(released.status).toBe(200)
    // The member who started the run keeps the authority after a reassignment, so no revision check is added.
    expect(JSON.stringify(commits[0])).not.toContain('revision = :expectedRevision')
    expect(await released.json()).toMatchObject({ state: 'finished', outcome: 'released', finishedBy: 'demo@example.com', canRelease: false })
    expect(store.state.claims.has(`${workspaceId}|core-team|task-1`)).toBe(false)
    const again = await app.request(`http://localhost/api/teams/core-team/agent-runs/${held.runId}/release`, { method: 'POST', headers })
    expect(again.status).toBe(200)
  })

  test('rebuilds a release that a concurrent report overtakes so it returns the closed row', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const runKey = `${workspaceId}|core-team|${held.runId}`
    const commit = store.commit.bind(store)
    let overtaken = false
    store.commit = async (items, fenceItemCount) => {
      const current = store.state.runs.get(runKey)
      if (!overtaken && current) {
        overtaken = true
        const reportedAt = new Date(Date.now() + 1_000)
        store.applyTransactItems(store.createReportItems(current, {
          schemaVersion: 1, runId: held.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-1',
          sequence: current.reportCount + 1, kind: 'progress', commentId: 'cmt_overtaking', verifications: [], artifacts: [],
          createdAt: reportedAt.toISOString(), createdBy: 'demo@example.com',
        }, reportedAt))
      }
      return commit(items, fenceItemCount)
    }
    const released = await app.request(`http://localhost/api/teams/core-team/agent-runs/${held.runId}/release`, { method: 'POST', headers })
    expect(released.status).toBe(200)
    const stored = store.state.runs.get(runKey)
    expect(stored).toMatchObject({ state: 'finished', outcome: 'released', reportCount: 1 })
    expect(await released.json()).toMatchObject({ state: 'finished', reportCount: 1, leaseExpiresAt: stored?.leaseExpiresAt })
  })

  test('lets only the assignee or a Team manager release a run', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', assigneeUserId: 'sato@example.com' })
    const foreign = { ...createHeldRun('task-1'), assigneeUserId: 'sato@example.com' }
    store.seed(foreign)
    const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    expect(await history.json()).toMatchObject({ items: [{ runId: foreign.runId, canRelease: false }], hasMore: false })
    const denied = await app.request(`http://localhost/api/teams/core-team/agent-runs/${foreign.runId}/release`, { method: 'POST', headers })
    expect(denied.status).toBe(403)
    expect(store.state.claims.has(`${workspaceId}|core-team|task-1`)).toBe(true)
  })

  test('lets the current assignee release a run started before a reassignment', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', assigneeUserId: 'demo@example.com' })
    const previous = { ...createHeldRun('task-1'), assigneeUserId: 'sato@example.com' }
    store.seed(previous)
    const commits: unknown[][] = []
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      commits.push([...items])
      await commit(items, fenceItemCount)
    }
    const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    expect(await history.json()).toMatchObject({ items: [{ runId: previous.runId, canRelease: true }] })
    const released = await app.request(`http://localhost/api/teams/core-team/agent-runs/${previous.runId}/release`, { method: 'POST', headers })
    expect(released.status).toBe(200)
    // Only the current assignment grants this release, so it commits only at the revision that was read.
    expect(commits[0]).toContainEqual({
      ConditionCheck: expect.objectContaining({
        Key: expect.objectContaining({ issueId: 'task-1' }),
        ConditionExpression: 'revision = :expectedRevision',
      }),
    })
  })

  test('does not offer a release to an assignee who can only view the Team', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role: 'viewer' })
    const held = createHeldRun('task-1')
    store.seed(held)
    const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    expect(history.status).toBe(200)
    expect(await history.json()).toMatchObject({ items: [{ runId: held.runId, canRelease: false }] })
    const denied = await app.request(`http://localhost/api/teams/core-team/agent-runs/${held.runId}/release`, { method: 'POST', headers })
    expect(denied.status).toBe(403)
  })

  test('reads defaults and saves Agent settings for Team managers with revision CAS', async () => {
    configureUnstartedAssignedWorkItem({ role: 'manager' })
    const read = await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })
    expect(await read.json()).toMatchObject({ revision: 0, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false })
    const keyed = { ...headers, 'Idempotency-Key': 'settings-1' }
    const saved = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers: keyed, body: JSON.stringify({ expectedRevision: 0, leaseMinutes: 60, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(saved.status).toBe(200)
    const savedBody = await saved.json()
    expect(savedBody).toMatchObject({ revision: 1, leaseMinutes: 60 })
    // A retry after a lost response replays the committed save.
    const retried = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers: keyed, body: JSON.stringify({ expectedRevision: 0, leaseMinutes: 60, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toEqual(savedBody)
    const changedRetry = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers: keyed, body: JSON.stringify({ expectedRevision: 0, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(changedRetry.status).toBe(409)
    // Reusing the key for a different save against the current revision is a conflict, not a second save.
    const reusedKey = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers: keyed, body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(reusedKey.status).toBe(409)
    const stale = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 0, leaseMinutes: 60, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(stale.status).toBe(409)
    // An older key stays spent after a later save with another key.
    const later = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'settings-2' },
      body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 90, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(later.status).toBe(200)
    const olderKey = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers: keyed, body: JSON.stringify({ expectedRevision: 2, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: true, requireOriginReview: false }),
    })
    expect(olderKey.status).toBe(409)
    const current = await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })
    expect(await current.json()).toMatchObject({ revision: 2, leaseMinutes: 90, allowTakeoverAfterLeaseExpiry: false })
  })

  test('saves ready statuses and briefs and returns them to agents', async () => {
    configureUnstartedAssignedWorkItem({ role: 'manager' })
    const body = {
      expectedRevision: 0, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false,
      readyStatusIds: ['ready'], brief: 'Run bun test before a PR.', projectBriefs: { refero: 'Add a story for each UI change.' },
    }
    const saved = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers: { ...headers, 'Idempotency-Key': 'settings-briefs' }, body: JSON.stringify(body),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ revision: 1, readyStatusIds: ['ready'], brief: body.brief, projectBriefs: body.projectBriefs })
    const service = createCanonicalPublicAgentRunService()
    expect(await runWithTestAppDependencies(() => service.getContext(credential, 'core-team')))
      .toMatchObject({ readyStatusIds: ['ready'], brief: body.brief, projectBriefs: body.projectBriefs })
    // Omitting the optional fields clears them, since a save replaces the settings.
    const cleared = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'settings-clear' },
      body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    const clearedBody = await cleared.json()
    expect(clearedBody).toMatchObject({ revision: 2, readyStatusIds: [], projectBriefs: {} })
    expect(clearedBody).not.toHaveProperty('brief')
    const invalid = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers, body: JSON.stringify({ ...body, expectedRevision: 2, readyStatusIds: ['ready', 'ready'] }),
    })
    expect(invalid.status).toBe(400)
    // A save that leaves out the origin check is refused, so a screen that does not know it cannot turn it off.
    const withoutOriginReview = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false }),
    })
    expect(withoutOriginReview.status).toBe(400)
    expect(await withoutOriginReview.json()).toMatchObject({ code: 'validation_failed', message: 'requireOriginReview must be a boolean.' })
  })

  test('lets only a Workspace administrator read and save the Workspace agent defaults', async () => {
    const defaultsUrl = 'http://localhost/api/workspace/agent-defaults'
    const defaults = { expectedRevision: 0, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: true, brief: 'Follow the Workspace rules.' }
    configureUnstartedAssignedWorkItem({ role: 'manager' })
    expect((await app.request(defaultsUrl, { headers })).status).toBe(403)
    expect((await app.request(defaultsUrl, { method: 'PUT', headers, body: JSON.stringify(defaults) })).status).toBe(403)

    configureUnstartedAssignedWorkItem({ role: 'manager', workspaceRole: 'admin' })
    expect(await (await app.request(defaultsUrl, { headers })).json()).toMatchObject({ revision: 0, leaseMinutes: 30 })
    const saved = await app.request(defaultsUrl, {
      method: 'PUT', headers: { ...headers, 'Idempotency-Key': 'defaults-1' }, body: JSON.stringify(defaults),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ revision: 1, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: true, brief: defaults.brief })
    // A retry with the same key replays the save; a stale revision is a conflict; unknown fields are refused.
    expect((await app.request(defaultsUrl, {
      method: 'PUT', headers: { ...headers, 'Idempotency-Key': 'defaults-1' }, body: JSON.stringify(defaults),
    })).status).toBe(200)
    expect((await app.request(defaultsUrl, {
      method: 'PUT', headers: { ...headers, 'Idempotency-Key': 'defaults-2' }, body: JSON.stringify(defaults),
    })).status).toBe(409)
    expect((await app.request(defaultsUrl, {
      method: 'PUT', headers, body: JSON.stringify({ ...defaults, expectedRevision: 1, projectBriefs: {} }),
    })).status).toBe(400)
  })

  test('applies the Workspace defaults to a Team without settings and its brief to a Team without one', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ role: 'manager' })
    const brief = 'Follow the Workspace rules.'
    store.state.workspaceDefaults.set(workspaceId, {
      ...createDefaultWorkspaceAgentDefaults(), revision: 1, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: true, brief,
      updatedAt: new Date().toISOString(), updatedBy: 'admin@example.com',
    })

    // A Team that never saved settings uses the Workspace values and passes its brief to agents.
    const team = await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })
    const teamBody: unknown = await team.json()
    expect(teamBody).toMatchObject({ revision: 0, leaseMinutes: 45, allowTakeoverAfterLeaseExpiry: true, workspaceBrief: brief })
    // The defaults revision only fences runs on the server.
    expect(teamBody).not.toHaveProperty('workspaceDefaultsRevision')
    const service = createCanonicalPublicAgentRunService()
    expect(await runWithTestAppDependencies(() => service.getContext(credential, 'core-team'))).toMatchObject({ brief })

    // A Team's own settings and brief take precedence; without a brief it still inherits the Workspace one.
    const own = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'team-own' },
      body: JSON.stringify({ expectedRevision: 0, leaseMinutes: 20, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, brief: 'Team rules.' }),
    })
    expect(await own.json()).toMatchObject({ revision: 1, leaseMinutes: 20, brief: 'Team rules.', workspaceBrief: brief })
    expect(await runWithTestAppDependencies(() => service.getContext(credential, 'core-team')))
      .toMatchObject({ brief: 'Team rules.' })
    await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'team-no-brief' },
      body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 20, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(await runWithTestAppDependencies(() => service.getContext(credential, 'core-team')))
      .toMatchObject({ brief, revision: 2 })
  })

  test('shows and edits only the briefs of Projects the caller can view', async () => {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem({ role: 'manager' })
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    store.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, brief: 'Team brief',
      projectBriefs: { refero: 'Visible brief', secret: 'Hidden brief' }, updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const read = await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })
    expect(await read.json()).toMatchObject({ brief: 'Team brief', projectBriefs: { refero: 'Visible brief' }, canManage: true })
    const service = createCanonicalPublicAgentRunService()
    expect((await runWithTestAppDependencies(() => service.getContext(credential, 'core-team')))).toEqual({
      schemaVersion: 1, teamId: 'core-team', revision: 1, acceptNewRuns: true, readyStatusIds: [], resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false,
      brief: 'Team brief', projectBriefs: { refero: 'Visible brief' }, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
    })
    // The closed run-settings schema keeps its original fields.
    expect(Object.keys(await runWithTestAppDependencies(() => service.getSettings(credential, 'core-team'))).sort()).toEqual([
      'allowTakeoverAfterLeaseExpiry', 'leaseMinutes', 'revision', 'schemaVersion', 'teamId', 'updatedAt', 'updatedBy',
    ])
    const saved = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'settings-visible' },
      body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, projectBriefs: { refero: 'Edited brief' } }),
    })
    expect(saved.status).toBe(200)
    expect((await saved.json()).projectBriefs).toEqual({ refero: 'Edited brief' })
    // The brief the manager cannot see is kept as saved, and they cannot set it.
    expect(store.state.settings.get(`${workspaceId}|core-team`)?.projectBriefs).toEqual({ refero: 'Edited brief', secret: 'Hidden brief' })
    // A retry after a lost response still replays once someone else changed the hidden brief.
    const current = store.state.settings.get(`${workspaceId}|core-team`)
    if (current) store.state.settings.set(`${workspaceId}|core-team`, { ...current, revision: 3, projectBriefs: { ...current.projectBriefs, secret: 'Changed elsewhere' } })
    const retried = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'settings-visible' },
      body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, projectBriefs: { refero: 'Edited brief' } }),
    })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toMatchObject({ revision: 2, projectBriefs: { refero: 'Edited brief' } })
    if (current) store.state.settings.set(`${workspaceId}|core-team`, current)
    const denied = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, projectBriefs: { secret: 'Overwrite' } }),
    })
    expect(denied.status).toBe(403)
    expect(store.state.settings.get(`${workspaceId}|core-team`)?.projectBriefs.secret).toBe('Hidden brief')
    // Briefs must name a Project of the Team, and briefs of Projects that left the Team are dropped.
    const outside = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, projectBriefs: { elsewhere: 'Brief' } }),
    })
    expect(outside.status).toBe(400)
    const stale = store.state.settings.get(`${workspaceId}|core-team`)
    if (stale) store.state.settings.set(`${workspaceId}|core-team`, { ...stale, projectBriefs: { ...stale.projectBriefs, removed: 'Old brief' } })
    const dropped = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'settings-drop' },
      body: JSON.stringify({ expectedRevision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, projectBriefs: { refero: 'Edited brief' } }),
    })
    expect(dropped.status).toBe(200)
    expect(store.state.settings.get(`${workspaceId}|core-team`)?.projectBriefs).toEqual({ refero: 'Edited brief', secret: 'Hidden brief' })
  })

  test('rejects Agent settings changes from Team members', async () => {
    configureUnstartedAssignedWorkItem({ role: 'member' })
    const read = await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ canManage: false })
    const response = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 0, leaseMinutes: 60, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(response.status).toBe(403)
  })
})

describe('Factory board route', () => {
  const headers = { Authorization: 'Bearer test-token' }
  const hourMs = 3_600_000

  /** Work Item the board fakes return. */
  type BoardWorkItem = {
    /** Work Item ID. */
    id: string
    /** Status category. */
    statusCategory: 'unstarted' | 'started' | 'completed'
    /** Assigned Project, if any. */
    assignedProjectId?: string
  }

  /**
   * Configures a member who can see Project `refero` but not `secret`, the given Work Items for both
   * the updated-at page and strong detail reads, and comments for report excerpts.
   *
   * @param workItems - Work Items of the Team.
   * @param comments - Comment bodies by comment ID; a deleted comment keeps its body and a deletion time.
   * @returns The Agent Run store and the recorded Work Item page reads.
   */
  function configureBoard(workItems: BoardWorkItem[], comments: Record<string, { body: string; deletedAt?: string }> = {}) {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem({ role: 'member' })
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'member' }]
    const base = getTestAppDependencies().workItems.teamIssues
    const pageReads: number[] = []
    /**
     * Builds the stored form of one fixture Work Item from the harness detail.
     *
     * @param workItem - Fixture Work Item.
     * @returns Work Item response item.
     */
    const toIssue = async (workItem: BoardWorkItem) => {
      const { issue } = await base.getTeamIssueDetail(workspaceId, 'core-team', workItem.id)
      const { assignedProjectId: _assignedProjectId, ...rest } = issue
      return {
        ...rest,
        title: `Title of ${workItem.id}`,
        assigneeUserId: 'demo@example.com',
        statusCategory: workItem.statusCategory,
        workflowStatusId: workItem.statusCategory === 'started' ? 'in-progress' : workItem.statusCategory === 'completed' ? 'done' : 'todo',
        ...(workItem.assignedProjectId === undefined ? {} : { assignedProjectId: workItem.assignedProjectId }),
      }
    }
    setTestAppDependencies({
      teamIssues: createTeamIssuesFake({
        ...base,
        async getPublicWorkItemPage() {
          throw new Error('The board must read started Work Items from the started index.')
        },
        async listStartedWorkItemIds(_directoryId, _teamId, options) {
          pageReads.push(options.limit)
          // The fake cursor is the offset into the Team's started Work Items.
          const offset = options.cursor === undefined ? 0 : Number(options.cursor)
          const started = workItems.filter((workItem) => workItem.statusCategory === 'started')
          const page = started.slice(offset, offset + options.limit)
          const next = offset + page.length
          return {
            workItemIds: page.map((workItem) => workItem.id),
            ...(next < started.length ? { nextCursor: String(next) } : {}),
          }
        },
        async getTeamIssueDetail(directoryId, teamId, issueId, options) {
          const workItem = workItems.find((candidate) => candidate.id === issueId)
          if (!workItem) throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
          const detail = await base.getTeamIssueDetail(directoryId, teamId, issueId, options)
          return { ...detail, issue: await toIssue(workItem) }
        },
      }),
      collaboration: createCollaborationStub({
        /**
         * Returns the fixture comment with the given ID.
         *
         * @param input - Comment lookup.
         * @returns The comment, or undefined when the fixture has none.
         */
        async getCommentSnapshot(input) {
          const comment = comments[input.commentId]
          if (comment === undefined) return undefined
          return {
            id: input.commentId, rootCommentId: input.commentId, authorMemberKey: 'demo@example.com', bodyMarkdown: comment.body,
            version: 1, mentionMemberKeys: [], createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
            ...(comment.deletedAt === undefined ? {} : { deletedAt: comment.deletedAt }), reactions: [], acceptedResolutions: [],
          }
        },
      }),
    })
    return { store, pageReads }
  }

  /**
   * Creates a run of the fixture member on a Work Item, started at a given time.
   *
   * @param workItemId - Work Item ID.
   * @param startedAt - Start time.
   * @returns Active run.
   */
  function createRunAt(workItemId: string, startedAt: Date): StoredAgentRun {
    return createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId,
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop-1' }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: startedAt,
      workflowStatusId: 'in-progress',
    })
  }

  /**
   * Reads the board and returns each Work Item's lane at the response time.
   *
   * @returns Parsed response and lanes by Work Item ID.
   */
  async function readBoard() {
    const response = await app.request('http://localhost/api/teams/core-team/agent-runs', { headers })
    expect(response.status).toBe(200)
    const body: TeamAgentRunBoardResponse = await response.json()
    const lanes = Object.fromEntries(body.items.map((item) => [item.workItem.id, classifyFactoryBoardItem(item, new Date(body.generatedAt))]))
    return { body, lanes }
  }

  test('returns the facts of every lane in one bounded response', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-processing', statusCategory: 'started', assignedProjectId: 'refero' },
      { id: 'task-stalled', statusCategory: 'started' },
      { id: 'task-blocked', statusCategory: 'started' },
      { id: 'task-paused', statusCategory: 'started' },
      { id: 'task-failed', statusCategory: 'started' },
      { id: 'task-old-failure', statusCategory: 'unstarted' },
      { id: 'task-closed-failure', statusCategory: 'completed' },
      { id: 'task-retried', statusCategory: 'started' },
      { id: 'task-done', statusCategory: 'completed' },
      { id: 'task-old-done', statusCategory: 'completed' },
      { id: 'task-released', statusCategory: 'started' },
      { id: 'task-runless', statusCategory: 'started' },
      { id: 'task-waiting', statusCategory: 'unstarted' },
    ], { cmt_blocker: { body: '[Claude Code]\n\nNeed a decision on the schema.' } })
    const processing = createRunAt('task-processing', new Date(now - 60_000))
    store.seed(processing)
    store.seed({ ...createRunAt('task-stalled', new Date(now - 2 * hourMs)), leaseExpiresAt: new Date(now - hourMs).toISOString() })
    const blocked = { ...createRunAt('task-blocked', new Date(now - 60_000)), reportCount: 1, lastReportKind: 'blocker' as const, lastReportAt: new Date(now).toISOString() }
    store.seed(blocked)
    store.state.reports.set(`${workspaceId}|core-team|${blocked.runId}|1`, {
      schemaVersion: 1, runId: blocked.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-blocked', sequence: 1,
      kind: 'blocker', commentId: 'cmt_blocker', verifications: [{ command: 'bun test', status: 'failed' }, { command: 'bun lint', status: 'passed' }],
      artifacts: [{ type: 'branch', url: 'https://github.com/example/repo/tree/topic' }], changedFileCount: 3,
      createdAt: new Date(now).toISOString(), createdBy: 'demo@example.com',
    })
    store.seed(finishAgentRun(createRunAt('task-paused', new Date(now - 3 * hourMs)), 'paused', 'agent', new Date(now - 2 * hourMs)))
    // A failure stays on the board without a time limit while the Work Item is started.
    store.seed(finishAgentRun(createRunAt('task-failed', new Date(now - 50 * hourMs)), 'failed', 'agent', new Date(now - 49 * hourMs)))
    // An old failure stays on the board after the Work Item left the started category.
    store.seed(finishAgentRun(createRunAt('task-old-failure', new Date(now - 60 * hourMs)), 'failed', 'agent', new Date(now - 59 * hourMs)))
    // A completed Work Item shows its failure only within the completed-lane window.
    store.seed(finishAgentRun(createRunAt('task-closed-failure', new Date(now - 60 * hourMs)), 'failed', 'agent', new Date(now - 59 * hourMs)))
    // A failure followed by a newer run is not shown as failed.
    store.seed(finishAgentRun(createRunAt('task-retried', new Date(now - 3 * hourMs)), 'failed', 'agent', new Date(now - 2 * hourMs)))
    const retry = createRunAt('task-retried', new Date(now - 60_000))
    store.seed(retry)
    store.seed(finishAgentRun(createRunAt('task-done', new Date(now - 2 * hourMs)), 'completed', 'agent', new Date(now - hourMs)))
    store.seed(finishAgentRun(createRunAt('task-old-done', new Date(now - 31 * hourMs)), 'completed', 'agent', new Date(now - 30 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-released', new Date(now - 2 * hourMs)), 'released', 'demo@example.com', new Date(now - hourMs)))

    const { body, lanes } = await readBoard()
    expect(lanes).toEqual({
      'task-processing': 'processing',
      'task-stalled': 'stalled',
      'task-blocked': 'decision',
      'task-paused': 'decision',
      'task-failed': 'failed',
      'task-old-failure': 'failed',
      'task-retried': 'processing',
      'task-done': 'completed',
      'task-released': 'no-run',
      'task-runless': 'no-run',
    })
    expect(body).toMatchObject({ activeRunsHasMore: false, finishedRunsHasMore: false, startedWorkItemsHasMore: false })
    const byId = new Map(body.items.map((item) => [item.workItem.id, item]))
    expect(byId.get('task-processing')).toMatchObject({
      workItem: { id: 'task-processing', title: 'Title of task-processing', statusCategory: 'started', workflowStatusId: 'in-progress', assignedProjectId: 'refero', assigneeUserId: 'demo@example.com', assigneeName: 'Demo User', assigneeEmail: 'demo@example.com' },
      run: { runId: processing.runId, state: 'active', stalled: false, canRelease: true, runtime: 'claude-code', agentName: 'Claude Code' },
    })
    expect(byId.get('task-retried')?.run?.runId).toBe(retry.runId)
    expect(byId.get('task-blocked')?.latestReport).toEqual({
      runId: blocked.runId, sequence: 1, kind: 'blocker', createdAt: new Date(now).toISOString(),
      excerpt: 'Need a decision on the schema.', verificationCounts: { passed: 1, failed: 1, skipped: 0 }, artifactCount: 1, changedFileCount: 3,
    })
    expect(byId.get('task-runless')).toEqual({
      workItem: { id: 'task-runless', title: 'Title of task-runless', workflowStatusId: 'in-progress', statusCategory: 'started', assigneeUserId: 'demo@example.com', assigneeName: 'Demo User', assigneeEmail: 'demo@example.com' },
    })
    // Finished runs are never offered for release, and no table key or cursor leaves the server.
    expect(byId.get('task-released')?.run).toMatchObject({ outcome: 'released', canRelease: false })
    const text = JSON.stringify(body)
    expect(text).not.toContain('instanceIdHash')
    expect(text).not.toContain('credentialId')
    expect(text).not.toContain('cursor')
  })

  test('shows only Work Items in Projects the viewer can see and omits deleted comments', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-visible', statusCategory: 'started', assignedProjectId: 'refero' },
      { id: 'task-hidden', statusCategory: 'started', assignedProjectId: 'secret' },
      { id: 'task-hidden-runless', statusCategory: 'started', assignedProjectId: 'secret' },
    ], { cmt_deleted: { body: '[Claude Code]\n\nRemoved text', deletedAt: '2026-10-22T00:10:00.000Z' } })
    const visible = { ...createRunAt('task-visible', new Date(now - 60_000)), reportCount: 1, lastReportKind: 'handoff' as const, lastReportAt: new Date(now).toISOString() }
    store.seed(visible)
    store.state.reports.set(`${workspaceId}|core-team|${visible.runId}|1`, {
      schemaVersion: 1, runId: visible.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-visible', sequence: 1,
      kind: 'handoff', commentId: 'cmt_deleted', verifications: [], artifacts: [], createdAt: new Date(now).toISOString(), createdBy: 'demo@example.com',
    })
    store.seed(createRunAt('task-hidden', new Date(now - 60_000)))
    const { body, lanes } = await readBoard()
    expect(lanes).toEqual({ 'task-visible': 'decision' })
    expect(body.items[0]?.latestReport).not.toHaveProperty('excerpt')
    expect(JSON.stringify(body)).not.toContain('task-hidden')
  })

  test('reads recent and failed runs from the finished-run index however many older runs the Team has', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-done', statusCategory: 'completed' },
      { id: 'task-old-failure', statusCategory: 'started' },
    ])
    for (let index = 0; index < 5_000; index += 1) {
      store.seed(finishAgentRun(createRunAt(`old-${index}`, new Date(now - 50 * hourMs)), 'completed', 'agent', new Date(now - 49 * hourMs)))
    }
    store.seed(finishAgentRun(createRunAt('task-done', new Date(now - 2 * hourMs)), 'completed', 'agent', new Date(now - hourMs)))
    store.seed(finishAgentRun(createRunAt('task-old-failure', new Date(now - 100 * hourMs)), 'failed', 'agent', new Date(now - 99 * hourMs)))
    store.listFinishedRuns = async () => {
      throw new Error('The board must not scan the finished runs.')
    }
    const listFinishedRunsByTime = store.listFinishedRunsByTime.bind(store)
    const reads: { group: string; since: string | undefined }[] = []
    store.listFinishedRunsByTime = async (directoryId, teamId, group, since, cursor, limit) => {
      reads.push({ group, since })
      return listFinishedRunsByTime(directoryId, teamId, group, since, cursor, limit)
    }
    const { body, lanes } = await readBoard()
    expect(lanes).toEqual({ 'task-done': 'completed', 'task-old-failure': 'failed' })
    expect(body.finishedRunsHasMore).toBe(false)
    // Only the completed-lane window is read from the other finished runs; failures are read without a time limit.
    expect(reads).toHaveLength(2)
    expect(reads.find((read) => read.group === 'failed')?.since).toBeUndefined()
    const since = reads.find((read) => read.group === 'other')?.since
    const windowMs = since === undefined ? Number.NaN : now - Date.parse(since)
    expect(windowMs).toBeGreaterThan(23 * hourMs)
    expect(windowMs).toBeLessThanOrEqual(24 * hourMs)
  })

  test('bounds the finished runs and Work Items it evaluates and says so', async () => {
    const now = Date.now()
    const workItems: BoardWorkItem[] = Array.from({ length: 400 }, (_, index) => ({ id: `task-${index}`, statusCategory: 'unstarted' }))
    const { store, pageReads } = configureBoard(workItems)
    for (let index = 0; index < 600; index += 1) {
      store.seed(finishAgentRun(createRunAt(`old-${index}`, new Date(now - 50 * hourMs)), 'failed', 'agent', new Date(now - 49 * hourMs)))
    }
    const listFinishedRunsByTime = store.listFinishedRunsByTime.bind(store)
    const finishedLimits: number[] = []
    store.listFinishedRunsByTime = async (directoryId, teamId, group, since, cursor, limit) => {
      if (group === 'failed') finishedLimits.push(limit)
      return listFinishedRunsByTime(directoryId, teamId, group, since, cursor, limit)
    }
    const { body } = await readBoard()
    expect(body).toMatchObject({ items: [], finishedRunsHasMore: true, startedWorkItemsHasMore: false })
    expect(finishedLimits.reduce((sum, limit) => sum + limit, 0)).toBe(500)
    expect(pageReads).toEqual([100])
  })

  test('reads one page of active runs in lease order and reports the bound', async () => {
    const now = Date.now()
    const workItems: BoardWorkItem[] = Array.from({ length: 101 }, (_, index) => ({ id: `task-${index}`, statusCategory: 'started' }))
    const { store } = configureBoard(workItems)
    // A higher index starts earlier, so its lease expires earlier.
    for (let index = 0; index < 101; index += 1) store.seed(createRunAt(`task-${index}`, new Date(now - index * 60_000)))
    const listActiveRuns = store.listActiveRuns.bind(store)
    const activeLimits: number[] = []
    store.listActiveRuns = async (directoryId, teamId, cursor, limit) => {
      activeLimits.push(limit)
      return listActiveRuns(directoryId, teamId, cursor, limit)
    }
    const { body } = await readBoard()
    expect(activeLimits).toEqual([100])
    expect(body.activeRunsHasMore).toBe(true)
    expect(body.items.slice(0, 3).map((item) => item.workItem.id)).toEqual(['task-100', 'task-99', 'task-98'])
    // The run beyond the page is still shown through the started Work Items, with its newest run.
    expect(body.items.find((item) => item.workItem.id === 'task-0')?.run?.state).toBe('active')
  })

  test('reports a Work Item page bound that was reached', async () => {
    configureBoard([{ id: 'task-1', statusCategory: 'started' }])
    const base = getTestAppDependencies().workItems.teamIssues
    const pageLimits: number[] = []
    setTestAppDependencies({
      teamIssues: createTeamIssuesFake({
        ...base,
        async listStartedWorkItemIds(directoryId, teamId, options) {
          pageLimits.push(options.limit)
          const page = await base.listStartedWorkItemIds(directoryId, teamId, options)
          return { ...page, nextCursor: 'next' }
        },
      }),
    })
    const { body } = await readBoard()
    expect(body.startedWorkItemsHasMore).toBe(true)
    expect(pageLimits).toEqual([100, 100, 100])
  })

  test('continues every lane that reached its bound until all failures and started Work Items are shown', async () => {
    const now = Date.now()
    const failedItems: BoardWorkItem[] = Array.from({ length: 600 }, (_, index) => ({ id: `failed-${index}`, statusCategory: 'unstarted' }))
    const startedItems: BoardWorkItem[] = Array.from({ length: 350 }, (_, index) => ({ id: `started-${index}`, statusCategory: 'started' }))
    const { store } = configureBoard([...failedItems, ...startedItems])
    for (let index = 0; index < 600; index += 1) {
      store.seed(finishAgentRun(createRunAt(`failed-${index}`, new Date(now - 50 * hourMs)), 'failed', 'agent', new Date(now - 49 * hourMs)))
    }
    for (let index = 0; index < 350; index += 1) {
      store.seed(finishAgentRun(createRunAt(`started-${index}`, new Date(now - 3 * hourMs)), 'paused', 'agent', new Date(now - 2 * hourMs)))
    }
    const first = await readBoard()
    expect(first.body).toMatchObject({ finishedRunsHasMore: true, startedWorkItemsHasMore: true, activeRunsHasMore: false })
    expect(first.body.continuation).toBeString()
    // The token is sealed: none of its parts reveals a DynamoDB key, and a changed token is refused.
    const token = first.body.continuation ?? ''
    for (const part of token.split('.')) expect(Buffer.from(part, 'base64url').toString('utf8')).not.toContain('Partition')
    const tampered = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`
    expect((await app.request(
      `http://localhost/api/teams/core-team/agent-runs?continuation=${encodeURIComponent(tampered)}`,
      { headers },
    )).status).toBe(400)
    const seen = new Set(first.body.items.map((item) => item.workItem.id))
    let continuation = first.body.continuation
    let pages = 1
    while (continuation !== undefined) {
      const response = await app.request(
        `http://localhost/api/teams/core-team/agent-runs?continuation=${encodeURIComponent(continuation)}`,
        { headers },
      )
      expect(response.status).toBe(200)
      const body: TeamAgentRunBoardResponse = await response.json()
      // A later page is evaluated at the first page's read time, so lanes and windows agree.
      expect(body.generatedAt).toBe(first.body.generatedAt)
      for (const item of body.items) seen.add(item.workItem.id)
      continuation = body.continuation
      pages += 1
      expect(pages).toBeLessThan(5)
    }
    // 600 failed runs need a second page of the failed lane; 350 started Work Items a second page of their source.
    expect(pages).toBe(2)
    for (const item of [...failedItems, ...startedItems]) expect(seen.has(item.id)).toBe(true)
  })

  test('rejects a malformed, forged, or foreign board continuation', async () => {
    configureBoard([])
    const read = async (continuation: string) => (await app.request(
      `http://localhost/api/teams/core-team/agent-runs?continuation=${encodeURIComponent(continuation)}`,
      { headers },
    )).status
    expect(await read('not-a-token')).toBe(400)
    // A readable token, as an earlier version issued, is refused: tokens are sealed by the server.
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
    expect(await read(encode({ version: 1, since: new Date().toISOString(), failed: 'x' }))).toBe(400)
    expect(await read(`b1.${'A'.repeat(16)}.${'A'.repeat(20)}.${'A'.repeat(22)}`)).toBe(400)
  })

  test('requires a session and a Team the caller can view', async () => {
    configureBoard([])
    expect((await app.request('http://localhost/api/teams/core-team/agent-runs')).status).toBe(401)
    expect((await app.request('http://localhost/api/teams/unknown-team/agent-runs', { headers })).status).toBe(404)
    resetTestApp()
    const { projectOptions } = configureUnstartedAssignedWorkItem({ role: 'member' })
    projectOptions.projectAccesses = []
    expect((await app.request('http://localhost/api/teams/core-team/agent-runs', { headers })).status).toBe(403)
  })

  test('leaves out empty profile fields instead of returning a board the Web application rejects', async () => {
    const { store } = configureBoard([{ id: 'task-processing', statusCategory: 'started' }])
    store.seed(createRunAt('task-processing', new Date(Date.now() - 60_000)))
    const cognito = getTestAppDependencies().authentication.cognito
    setTestAppDependencies({
      cognito: {
        ...cognito,
        /**
         * Returns a profile without a name or an email address.
         *
         * @param userId - Member ID.
         * @returns Profile with empty fields.
         */
        async getUserProfile(userId) {
          return { id: userId, username: userId, email: '', name: '' }
        },
      },
    })

    const { body } = await readBoard()
    expect(body.items[0]?.workItem).not.toHaveProperty('assigneeName')
    expect(body.items[0]?.workItem).not.toHaveProperty('assigneeEmail')
  })

  test('shows assignees by ID when their profiles cannot be read', async () => {
    const { store } = configureBoard([{ id: 'task-processing', statusCategory: 'started' }])
    store.seed(createRunAt('task-processing', new Date(Date.now() - 60_000)))
    const cognito = getTestAppDependencies().authentication.cognito
    setTestAppDependencies({
      cognito: {
        ...cognito,
        /**
         * Fails like a throttled user pool, with the member's address in the message.
         *
         * @param userId - Member ID.
         * @returns Never; always rejects.
         */
        async getUserProfile(userId) {
          throw new CognitoServiceError(429, 'TooManyRequestsException', `Rate exceeded for "${userId}".`)
        },
      },
    })
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      const { body, lanes } = await readBoard()
      expect(lanes).toEqual({ 'task-processing': 'processing' })
      expect(body.items[0]?.workItem.assigneeUserId).toBe('demo@example.com')
      expect(body.items[0]?.workItem).not.toHaveProperty('assigneeName')
      expect(body.items[0]?.workItem).not.toHaveProperty('assigneeEmail')
    } finally {
      console.warn = originalWarn
    }
    // The failure is logged by its code and the request's correlation ID, never with the message that names the member.
    expect(warnings).toEqual([['Failed to read a Factory board assignee profile:', { correlationId: expect.any(String), teamId: 'core-team', code: 'TooManyRequestsException' }]])
    expect(JSON.stringify(warnings)).not.toContain('demo@example.com')
  })

  test('shows assignees by ID instead of waiting for a profile lookup that does not answer', async () => {
    const { store } = configureBoard([{ id: 'task-processing', statusCategory: 'started' }])
    store.seed(createRunAt('task-processing', new Date(Date.now() - 60_000)))
    const cognito = getTestAppDependencies().authentication.cognito
    setTestAppDependencies({
      cognito: {
        ...cognito,
        /**
         * Never answers, like a user pool request that hangs.
         *
         * @returns A promise that never settles.
         */
        getUserProfile() {
          return new Promise(() => undefined)
        },
      },
    })

    const startedAt = Date.now()
    const { body, lanes } = await readBoard()
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect(lanes).toEqual({ 'task-processing': 'processing' })
    expect(body.items[0]?.workItem).not.toHaveProperty('assigneeName')
  })

  test('fails closed instead of returning an empty board when stored runs are inconsistent', async () => {
    const now = Date.now()
    const { store } = configureBoard([{ id: 'task-1', statusCategory: 'started' }])
    store.seed(createRunAt('task-1', new Date(now - 60_000)))
    store.seed(createRunAt('task-1', new Date(now - 30_000)))
    const twoActive = await app.request('http://localhost/api/teams/core-team/agent-runs', { headers })
    expect(twoActive.status).toBe(503)

    resetTestApp()
    const second = configureBoard([{ id: 'task-1', statusCategory: 'started' }])
    second.store.listFinishedRunsByTime = async () => {
      throw createAgentRunIntegrityError()
    }
    const corrupt = await app.request('http://localhost/api/teams/core-team/agent-runs', { headers })
    expect(corrupt.status).toBe(503)
    expect(await corrupt.json()).not.toHaveProperty('items')
  })

  /**
   * Saves a report of a run in the store, as a report request would.
   *
   * @param store - Agent Run store.
   * @param run - Run the report belongs to.
   * @param sequence - Position of the report within the run.
   * @param kind - Report kind.
   * @param createdAt - Report time.
   */
  function seedReport(store: InMemoryAgentRunStore, run: StoredAgentRun, sequence: number, kind: AgentRunReportKind, createdAt: Date) {
    store.state.reports.set(`${workspaceId}|core-team|${run.runId}|${sequence}`, {
      schemaVersion: 1, runId: run.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: run.workItemId, sequence,
      kind, commentId: `cmt_${run.runId}_${sequence}`, verifications: [], artifacts: [], createdAt: createdAt.toISOString(), createdBy: 'demo@example.com',
    })
  }

  /**
   * Reads the Factory analytics of the last day.
   *
   * @param now - End of the period in epoch milliseconds.
   * @returns Parsed response.
   */
  async function readAnalytics(now: number): Promise<TeamFactoryAnalyticsResponse> {
    const query = new URLSearchParams({ from: new Date(now - 24 * hourMs).toISOString(), to: new Date(now).toISOString() })
    const response = await app.request(`http://localhost/api/teams/core-team/agent-runs/analytics?${query}`, { headers })
    expect(response.status).toBe(200)
    return await response.json()
  }

  test('measures outcomes, rework, interventions, and station dwell of the runs that finished in the period', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-retried', statusCategory: 'completed', assignedProjectId: 'refero' },
      { id: 'task-resumed', statusCategory: 'completed' },
      { id: 'task-released', statusCategory: 'started' },
      { id: 'task-hidden', statusCategory: 'completed', assignedProjectId: 'secret' },
      { id: 'task-old', statusCategory: 'completed' },
    ])
    const failed = { ...finishAgentRun(createRunAt('task-retried', new Date(now - 10 * hourMs)), 'failed', 'agent', new Date(now - 7 * hourMs)), reportCount: 3 }
    store.seed(failed)
    seedReport(store, failed, 1, 'progress', new Date(now - 9 * hourMs))
    seedReport(store, failed, 2, 'verification', new Date(now - 8 * hourMs))
    seedReport(store, failed, 3, 'artifact', new Date(now - 7.5 * hourMs))
    store.seed(finishAgentRun(createRunAt('task-retried', new Date(now - 6 * hourMs)), 'completed', 'agent', new Date(now - 5 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-resumed', new Date(now - 10 * hourMs)), 'paused', 'agent', new Date(now - 9 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-resumed', new Date(now - 8 * hourMs)), 'completed', 'agent', new Date(now - 7 * hourMs)))
    store.seed({ ...finishAgentRun(createRunAt('task-released', new Date(now - 4 * hourMs)), 'released', 'demo@example.com', new Date(now - 3 * hourMs)), runtime: 'codex' })
    store.seed(finishAgentRun(createRunAt('task-hidden', new Date(now - 4 * hourMs)), 'completed', 'agent', new Date(now - 3 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-old', new Date(now - 40 * hourMs)), 'failed', 'agent', new Date(now - 30 * hourMs)))

    const body = await readAnalytics(now)
    expect(body).toMatchObject({
      finishedRuns: 5,
      outcomes: { completed: 2, paused: 1, failed: 1, released: 1, superseded: 0 },
      successRate: 50,
      reworkRuns: 1,
      reworkRate: 20,
      interventions: 1,
      finishedRunsHasMore: false,
      workItemsHasMore: false,
      historyHasMore: false,
    })
    expect(body.stageLeadTimes).toEqual([
      { stage: 'build', medianHours: 1, sampleSize: 5 },
      { stage: 'verify', medianHours: 0.5, sampleSize: 1 },
      { stage: 'artifact', medianHours: 0.5, sampleSize: 1 },
      { stage: 'decision', medianHours: 1, sampleSize: 1 },
    ])
    expect(body.runtimes).toEqual([
      { runtime: 'claude-code', finishedRuns: 4, outcomes: { completed: 2, paused: 1, failed: 1, released: 0, superseded: 0 }, successRate: 66.7, reworkRuns: 1, reworkRate: 25, interventions: 0 },
      { runtime: 'codex', finishedRuns: 1, outcomes: { completed: 0, paused: 0, failed: 0, released: 1, superseded: 0 }, successRate: 0, reworkRuns: 0, reworkRate: 0, interventions: 1 },
    ])
    expect(JSON.stringify(body)).not.toContain('task-hidden')
    expect(JSON.stringify(body)).not.toContain('cursor')
  })

  test('adds up the telemetry usage of the period\'s runs per Project and Work Item, with the cost only of the viewer\'s own runs for a member (ADR 0111)', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-refero', statusCategory: 'completed', assignedProjectId: 'refero' },
      { id: 'task-loose', statusCategory: 'completed' },
      { id: 'task-hidden', statusCategory: 'completed', assignedProjectId: 'secret' },
    ])
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage })
    const teammate = 'teammate@example.com'
    store.seed(finishAgentRun(createRunAt('task-refero', new Date(now - 3 * hourMs)), 'completed', 'agent', new Date(now - 2 * hourMs)))
    store.seed(finishAgentRun({ ...createRunAt('task-loose', new Date(now - 5 * hourMs)), assigneeUserId: teammate }, 'completed', 'agent', new Date(now - 4 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-hidden', new Date(now - 7 * hourMs)), 'completed', 'agent', new Date(now - 6 * hourMs)))
    /**
     * Records one bucket of a member's laptop instance.
     *
     * @param at - Bucket time.
     * @param inputTokens - Input tokens.
     * @param batchId - Export ID.
     * @param memberKey - Member whose agent reported it.
     */
    const record = (at: number, inputTokens: number, batchId: string, memberKey = 'demo@example.com') => usage.recordBatch(workspaceId, memberKey, batchId, [{
      bucketStart: formatUsageBucketStart(at), instanceIdHash: hashAgentInstanceId('laptop-1'), model: 'claude-sonnet-5-5',
      inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costMicroUsd: inputTokens * 10, requestCount: 1, durationMs: 0,
    }])
    await record(now - 2.5 * hourMs, 500, 'refero')
    await record(now - 4.5 * hourMs, 200, 'loose', teammate)
    await record(now - 6.5 * hourMs, 900, 'hidden')
    // Usage outside every run is not part of the period's runs.
    await record(now - 3.5 * hourMs, 50, 'between')

    const body = await readAnalytics(now)
    // The member sees the cost of their own run only, so the total, which has a teammate's run, has none.
    expect(body.usage).toEqual({
      total: {
        inputTokens: 700, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, requestCount: 2, models: ['claude-sonnet-5-5'], aiDurationMs: 0,
        byModel: [{ model: 'claude-sonnet-5-5', inputTokens: 700, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, requestCount: 2, aiDurationMs: 0 }],
        hasMore: false,
      },
      projects: [
        { projectId: 'refero', usage: expect.objectContaining({ inputTokens: 500, estimatedCostMicroUsd: 5_000 }) },
        { usage: expect.not.objectContaining({ estimatedCostMicroUsd: expect.anything() }) },
      ],
      workItems: [
        { workItemId: 'task-refero', title: 'Title of task-refero', projectId: 'refero', usage: expect.objectContaining({ inputTokens: 500, estimatedCostMicroUsd: 5_000 }) },
        { workItemId: 'task-loose', title: 'Title of task-loose', usage: expect.objectContaining({ inputTokens: 200 }) },
      ],
      // The runs started in the default workflow's In progress status, which counts toward implementation.
      phases: [{ phaseKey: 'implementation', usage: expect.objectContaining({ inputTokens: 700 }) }],
      runsHasMore: false,
    })
    expect(body.usage?.workItems[1]?.usage.estimatedCostMicroUsd).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('task-hidden')
    // Both visible Work Items have no estimate, so they share the unsized group of the size axis.
    expect(body.comparison).toMatchObject({ axis: { kind: 'size' }, outliers: [], unsizedWorkItems: 2 })
  })

  test('reads a past period without spending its budget on runs that finished after it', async () => {
    const now = Date.now()
    const { store } = configureBoard([{ id: 'task-past', statusCategory: 'completed' }])
    for (let index = 0; index < 1_001; index += 1) {
      store.seed(finishAgentRun(createRunAt(`later-${index}`, new Date(now - 2 * hourMs)), 'failed', 'agent', new Date(now - hourMs)))
    }
    store.seed(finishAgentRun(createRunAt('task-past', new Date(now - 50 * hourMs)), 'failed', 'agent', new Date(now - 49 * hourMs)))
    const query = new URLSearchParams({ from: new Date(now - 72 * hourMs).toISOString(), to: new Date(now - 48 * hourMs).toISOString() })
    const response = await app.request(`http://localhost/api/teams/core-team/agent-runs/analytics?${query}`, { headers })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ finishedRuns: 1, outcomes: { failed: 1 }, finishedRunsHasMore: false })
  })

  test('bounds the Work Items whose history it reads and says so', async () => {
    const now = Date.now()
    const workItems: BoardWorkItem[] = Array.from({ length: 201 }, (_, index) => ({ id: `task-${String(index).padStart(3, '0')}`, statusCategory: 'completed' }))
    const { store } = configureBoard(workItems)
    for (const workItem of workItems) {
      store.seed(finishAgentRun(createRunAt(workItem.id, new Date(now - 2 * hourMs)), 'completed', 'agent', new Date(now - hourMs)))
    }
    const body = await readAnalytics(now)
    expect(body).toMatchObject({ finishedRuns: 200, successRate: 100, workItemsHasMore: true, finishedRunsHasMore: false })
  })

  test('validates the period and requires a session and a Team the caller can view', async () => {
    configureBoard([])
    const path = 'http://localhost/api/teams/core-team/agent-runs/analytics'
    const period = '?from=2026-10-01T00:00:00Z&to=2026-10-31T00:00:00Z'
    expect((await app.request(`${path}${period}`)).status).toBe(401)
    expect((await app.request(`${path}${period}`, { headers })).status).toBe(200)
    expect((await app.request(`${path}?to=2026-10-31T00:00:00Z`, { headers })).status).toBe(400)
    expect((await app.request(`${path}?from=2026-10-01&to=2026-10-31T00:00:00Z`, { headers })).status).toBe(400)
    expect((await app.request(`${path}?from=2026-10-31T00:00:00Z&to=2026-10-01T00:00:00Z`, { headers })).status).toBe(400)
    const tooLong = await app.request(`${path}?from=2026-01-01T00:00:00Z&to=2026-10-31T00:00:00Z`, { headers })
    expect(tooLong.status).toBe(400)
    expect(await tooLong.json()).toMatchObject({ code: 'validation_failed' })
    expect((await app.request(`${path}${period}&compareFieldId=field-size`, { headers })).status).toBe(200)
    expect((await app.request(`${path}${period}&compareFieldId=story.points`, { headers })).status).toBe(200)
    const badField = await app.request(`${path}${period}&compareFieldId=${encodeURIComponent('a#b')}`, { headers })
    expect(badField.status).toBe(400)
    expect(await badField.json()).toMatchObject({ code: 'validation_failed' })
    expect((await app.request(`http://localhost/api/teams/unknown-team/agent-runs/analytics${period}`, { headers })).status).toBe(404)
  })

  /**
   * Reads the Run history of the last two days.
   *
   * @param now - End of the period in epoch milliseconds.
   * @param filters - Extra query parameters.
   * @returns Parsed response.
   */
  async function readHistory(now: number, filters: Record<string, string> = {}): Promise<TeamAgentRunHistoryResponse> {
    const query = new URLSearchParams({ from: new Date(now - 48 * hourMs).toISOString(), to: new Date(now).toISOString(), ...filters })
    const response = await app.request(`http://localhost/api/teams/core-team/agent-runs/history?${query}`, { headers })
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    return await response.json()
  }

  test('lists the runs that finished in the period on visible Work Items, newest first, with filters', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-failed', statusCategory: 'started', assignedProjectId: 'refero' },
      { id: 'task-done', statusCategory: 'completed' },
      { id: 'task-hidden', statusCategory: 'completed', assignedProjectId: 'secret' },
      { id: 'task-old', statusCategory: 'completed' },
      { id: 'task-active', statusCategory: 'started' },
    ])
    const failed = finishAgentRun(createRunAt('task-failed', new Date(now - 10 * hourMs)), 'failed', 'agent', new Date(now - 9 * hourMs))
    const done = { ...finishAgentRun(createRunAt('task-done', new Date(now - 4 * hourMs)), 'completed', 'agent', new Date(now - 3 * hourMs)), runtime: 'codex' as const }
    store.seed(failed)
    store.seed(done)
    store.seed(finishAgentRun(createRunAt('task-hidden', new Date(now - 4 * hourMs)), 'completed', 'agent', new Date(now - 2 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-old', new Date(now - 80 * hourMs)), 'failed', 'agent', new Date(now - 70 * hourMs)))
    store.seed(createRunAt('task-active', new Date(now - hourMs)))

    const all = await readHistory(now)
    expect(all.runs.map((run) => [run.workItemId, run.outcome])).toEqual([['task-done', 'completed'], ['task-failed', 'failed']])
    expect(all.runs[1]).toMatchObject({ runId: failed.runId, workItemTitle: 'Title of task-failed', projectId: 'refero', state: 'finished' })
    expect(all.hasMore).toBe(false)
    expect(JSON.stringify(all)).not.toContain('task-hidden')
    expect(JSON.stringify(all)).not.toContain('cursor')

    expect((await readHistory(now, { outcome: 'failed' })).runs.map((run) => run.runId)).toEqual([failed.runId])
    expect((await readHistory(now, { runtime: 'codex' })).runs.map((run) => run.runId)).toEqual([done.runId])
    expect((await readHistory(now, { projectId: 'refero' })).runs.map((run) => run.runId)).toEqual([failed.runId])
    expect((await readHistory(now, { assigneeUserId: 'someone-else' })).runs).toEqual([])
  })

  test('says why each run did not finish as completed, with that run\'s own last report', async () => {
    const now = Date.now()
    const { store } = configureBoard([
      { id: 'task-verify', statusCategory: 'started' },
      { id: 'task-paused', statusCategory: 'started' },
      { id: 'task-released', statusCategory: 'started' },
      { id: 'task-superseded', statusCategory: 'started' },
      { id: 'task-silent', statusCategory: 'started' },
      { id: 'task-done', statusCategory: 'completed' },
    ], {
      cmt_verify_2: { body: '[Claude Code]\n\nbun test が 2 件落ちています。' },
      cmt_done_1: { body: '[Claude Code]\n\nDone.' },
    })
    const verify = { ...finishAgentRun(createRunAt('task-verify', new Date(now - 10 * hourMs)), 'failed', 'agent', new Date(now - 9 * hourMs)), reportCount: 2 }
    store.seed(verify)
    seedReport(store, verify, 1, 'progress', new Date(now - 9.8 * hourMs))
    store.state.reports.set(`${workspaceId}|core-team|${verify.runId}|2`, {
      schemaVersion: 1, runId: verify.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-verify', sequence: 2,
      kind: 'verification', commentId: 'cmt_verify_2', verifications: [{ command: 'bun test', status: 'failed' }, { command: 'bun lint', status: 'passed' }],
      artifacts: [], createdAt: new Date(now - 9.5 * hourMs).toISOString(), createdBy: 'demo@example.com',
    })
    // A later run of the same Work Item reports afterwards; the failed run keeps its own last report.
    const retry = { ...finishAgentRun(createRunAt('task-verify', new Date(now - 8 * hourMs)), 'paused', 'agent', new Date(now - 7 * hourMs)), reportCount: 1 }
    store.seed(retry)
    seedReport(store, retry, 1, 'handoff', new Date(now - 7.5 * hourMs))
    store.seed(finishAgentRun(createRunAt('task-paused', new Date(now - 6 * hourMs)), 'paused', 'agent', new Date(now - 5.5 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-released', new Date(now - 5 * hourMs)), 'released', 'demo@example.com', new Date(now - 4.5 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-superseded', new Date(now - 4 * hourMs)), 'superseded', 'agent', new Date(now - 3.5 * hourMs)))
    store.seed(finishAgentRun(createRunAt('task-silent', new Date(now - 3 * hourMs)), 'failed', 'agent', new Date(now - 2.5 * hourMs)))
    const done = { ...finishAgentRun(createRunAt('task-done', new Date(now - 2 * hourMs)), 'completed', 'agent', new Date(now - hourMs)), reportCount: 1 }
    store.seed(done)
    store.state.reports.set(`${workspaceId}|core-team|${done.runId}|1`, {
      schemaVersion: 1, runId: done.runId, directoryId: workspaceId, teamId: 'core-team', workItemId: 'task-done', sequence: 1,
      kind: 'progress', commentId: 'cmt_done_1', verifications: [], artifacts: [], createdAt: new Date(now - 1.5 * hourMs).toISOString(), createdBy: 'demo@example.com',
    })

    const { runs } = await readHistory(now)
    const byRun = new Map(runs.map((run) => [run.runId, run]))
    expect(byRun.get(verify.runId)).toMatchObject({
      outcome: 'failed',
      stopReason: 'verification-failed',
      latestReport: {
        runId: verify.runId, sequence: 2, kind: 'verification', excerpt: 'bun test が 2 件落ちています。',
        verificationCounts: { passed: 1, failed: 1, skipped: 0 }, artifactCount: 0,
      },
    })
    expect(byRun.get(retry.runId)).toMatchObject({ stopReason: 'waiting-on-person', latestReport: { runId: retry.runId, kind: 'handoff' } })
    // A report whose comment cannot be read keeps its kind and counts without an excerpt.
    expect(byRun.get(retry.runId)?.latestReport).not.toHaveProperty('excerpt')
    expect(runs.map((run) => [run.workItemId, run.outcome, run.stopReason ?? null])).toEqual([
      ['task-done', 'completed', null],
      ['task-silent', 'failed', 'no-report'],
      ['task-superseded', 'superseded', 'stalled'],
      ['task-released', 'released', 'released'],
      ['task-paused', 'paused', 'waiting-on-person'],
      ['task-verify', 'paused', 'waiting-on-person'],
      ['task-verify', 'failed', 'verification-failed'],
    ])
    // A completed run carries neither a reason nor its report, and a run without reports has no report.
    expect(byRun.get(done.runId)).not.toHaveProperty('latestReport')
    expect(byRun.get(done.runId)).not.toHaveProperty('stopReason')
    expect(runs.find((run) => run.workItemId === 'task-silent')).not.toHaveProperty('latestReport')
  })

  test('bounds the runs it returns and says so', async () => {
    const now = Date.now()
    const workItems: BoardWorkItem[] = Array.from({ length: 201 }, (_, index) => ({ id: `task-${String(index).padStart(3, '0')}`, statusCategory: 'completed' }))
    const { store } = configureBoard(workItems)
    for (const workItem of workItems) {
      store.seed(finishAgentRun(createRunAt(workItem.id, new Date(now - 2 * hourMs)), 'completed', 'agent', new Date(now - hourMs)))
    }
    const body = await readHistory(now)
    expect(body.runs).toHaveLength(200)
    expect(body.hasMore).toBe(true)
  })

  test('stops reading runs of a narrow filter at its read bound and says so', async () => {
    const now = Date.now()
    const { store } = configureBoard([{ id: 'task-match', statusCategory: 'completed' }, { id: 'task-other', statusCategory: 'completed' }])
    store.seed(finishAgentRun(createRunAt('task-match', new Date(now - 47 * hourMs)), 'completed', 'agent', new Date(now - 46 * hourMs)))
    for (let index = 0; index < 650; index += 1) {
      store.seed(finishAgentRun(createRunAt('task-other', new Date(now - 2 * hourMs)), 'completed', 'agent', new Date(now - hourMs - index * 1_000)))
    }
    let reads = 0
    const getRun = store.getRun.bind(store)
    store.getRun = async (...args) => {
      reads += 1
      return getRun(...args)
    }
    const body = await readHistory(now, { runtime: 'codex' })
    expect(body.runs).toEqual([])
    expect(body.hasMore).toBe(true)
    expect(reads).toBe(600)
  })

  test('validates the Run history request and requires a session and a Team the caller can view', async () => {
    configureBoard([])
    const path = 'http://localhost/api/teams/core-team/agent-runs/history'
    const period = 'from=2026-10-01T00:00:00Z&to=2026-10-31T00:00:00Z'
    expect((await app.request(`${path}?${period}`)).status).toBe(401)
    expect((await app.request(`${path}?${period}`, { headers })).status).toBe(200)
    expect((await app.request(`${path}?to=2026-10-31T00:00:00Z`, { headers })).status).toBe(400)
    expect((await app.request(`${path}?from=2026-01-01T00:00:00Z&to=2026-10-31T00:00:00Z`, { headers })).status).toBe(400)
    // A day that does not exist is refused instead of rolling into the next month; a leap day is accepted.
    expect((await app.request(`${path}?from=2026-02-30T00:00:00Z&to=2026-03-10T00:00:00Z`, { headers })).status).toBe(400)
    expect((await app.request(`${path}?from=2028-02-29T00:00:00Z&to=2028-03-10T00:00:00Z`, { headers })).status).toBe(200)
    expect((await app.request(`${path}?${period}&outcome=exploded`, { headers })).status).toBe(400)
    expect((await app.request(`${path}?${period}&runtime=cursor`, { headers })).status).toBe(400)
    expect((await app.request(`${path}?${period}&assigneeUserId=${'x'.repeat(300)}`, { headers })).status).toBe(400)
    expect((await app.request(`http://localhost/api/teams/unknown-team/agent-runs/history?${period}`, { headers })).status).toBe(404)
  })
})

describe('Public Work Item actual dates', () => {
  test('returns the actual dates from their own endpoint and keeps them off the closed Work Item response', async () => {
    const { projectOptions } = configureUnstartedAssignedWorkItem()
    projectOptions.detailWorkflowStatusId = 'done'
    projectOptions.detailStatusCategory = 'completed'
    projectOptions.detailActualStartDate = '2026-06-10'
    projectOptions.detailActualEndDate = '2026-06-12'
    const workItems = createCanonicalPublicWorkItemService()

    expect(await runWithTestAppDependencies(() => workItems.getActualDates(credential, 'core-team', 'task-1')))
      .toEqual({
        schemaVersion: 1, teamId: 'core-team', workItemId: 'task-1', revision: expect.any(Number),
        actualStartDate: '2026-06-10', actualEndDate: '2026-06-12',
      })
    // Adding a property to the closed public Work Item schema would break existing clients.
    const workItem = await runWithTestAppDependencies(() => workItems.get(credential, 'core-team', 'task-1'))
    expect(workItem).not.toHaveProperty('actualStartDate')
    expect(workItem).not.toHaveProperty('actualEndDate')

    // A Work Item that has not started has neither date.
    projectOptions.detailWorkflowStatusId = 'todo'
    projectOptions.detailStatusCategory = 'unstarted'
    delete projectOptions.detailActualStartDate
    delete projectOptions.detailActualEndDate
    expect(await runWithTestAppDependencies(() => workItems.getActualDates(credential, 'core-team', 'task-1')))
      .toEqual({ schemaVersion: 1, teamId: 'core-team', workItemId: 'task-1', revision: expect.any(Number) })
  })
})

describe('Public Work Item key', () => {
  test('returns the key from its own endpoint and keeps it off the closed Work Item response', async () => {
    const { projectOptions } = configureUnstartedAssignedWorkItem()
    projectOptions.detailKeys = { 'task-1': 'CT-1' }
    const workItems = createCanonicalPublicWorkItemService()

    expect(await runWithTestAppDependencies(() => workItems.getKey(credential, 'core-team', 'task-1')))
      .toEqual({ schemaVersion: 1, teamId: 'core-team', workItemId: 'task-1', createdAt: expect.any(String), key: 'CT-1' })
    // Adding a property to the closed public Work Item schema would break existing clients.
    expect(await runWithTestAppDependencies(() => workItems.get(credential, 'core-team', 'task-1')))
      .not.toHaveProperty('key')
    // A Work Item created before keys existed has none.
    expect(await runWithTestAppDependencies(() => workItems.getKey(credential, 'core-team', 'task-2')))
      .toEqual({ schemaVersion: 1, teamId: 'core-team', workItemId: 'task-2', createdAt: expect.any(String) })
  })
})

describe('Agent telemetry usage', () => {
  const headers = { Authorization: 'Bearer test-token' }

  /**
   * Builds a Claude Code logs export with one `api_request` record.
   *
   * @param at - Request time.
   * @param instanceId - Raw agent instance ID.
   * @returns OTLP JSON export.
   */
  function usageExport(at: Date, instanceId: string): Record<string, unknown> {
    return {
      resourceLogs: [{
        resource: { attributes: [{ key: 'mukuroji.agent_instance', value: { stringValue: instanceId } }] },
        scopeLogs: [{
          logRecords: [{
            timeUnixNano: `${BigInt(at.getTime()) * 1_000_000n}`,
            body: { stringValue: 'claude_code.api_request' },
            attributes: [
              { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } },
              { key: 'input_tokens', value: { intValue: '100' } },
              { key: 'output_tokens', value: { intValue: '20' } },
              { key: 'cost_usd', value: { doubleValue: 0.01 } },
            ],
          }],
        }],
      }],
    }
  }

  /**
   * Reads the resource logs of an export built by {@link usageExport}.
   *
   * @param body - Export.
   * @returns Its resource logs.
   */
  function readResourceLogs(body: Record<string, unknown>): unknown[] {
    return Array.isArray(body.resourceLogs) ? body.resourceLogs : []
  }

  test('attributes received usage to the run of the same member and instance, with cost for its runner and managers (ADR 0111)', async () => {
    configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage })
    const telemetry = createCanonicalPublicAgentTelemetryService()
    const body = usageExport(new Date(Date.now() - 20_000), 'laptop')
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, body))).toEqual({ rejectedRecords: 0, duplicate: false })
    // A retried export adds nothing.
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, body))).toEqual({ rejectedRecords: 0, duplicate: true })
    // Usage of another instance of the same member is not this run's.
    await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, usageExport(new Date(Date.now() - 20_000), 'desktop')))
    // A teammate's agent reported the same usage.
    await usage.recordBatch(workspaceId, 'teammate@example.com', 'teammate-batch', [...usage.buckets.values()])
    const own = createHeldRun('task-1', 'laptop')
    const teammates = { ...own, assigneeUserId: 'teammate@example.com' }

    /**
     * Lists the Work Item's runs with one run seeded, as a caller with the given Team role.
     *
     * @param run - Run to seed.
     * @param role - Caller's Team role.
     * @returns The response body.
     */
    const listAs = async (run: typeof own, role: 'member' | 'manager'): Promise<unknown> => {
      const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started', role })
      store.seed(run)
      setTestAppDependencies({ agentRunUsage: usage })
      const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
      expect(history.status).toBe(200)
      return history.json()
    }

    const hidden = await listAs(teammates, 'member')
    expect(hidden).toMatchObject({
      items: [{ runId: own.runId, usage: { inputTokens: 100, outputTokens: 20, requestCount: 1, models: ['claude-sonnet-5-5'] } }],
      usageTotal: { inputTokens: 100, requestCount: 1 },
    })
    expect(JSON.stringify(hidden)).not.toContain('estimatedCostMicroUsd')
    // The member whose agent ran sees its cost, and so does a manager of the Work Item's Project.
    expect(await listAs(own, 'member')).toMatchObject({ items: [{ usage: { estimatedCostMicroUsd: 10_000 } }], usageTotal: { estimatedCostMicroUsd: 10_000 } })
    expect(await listAs(teammates, 'manager')).toMatchObject({ items: [{ usage: { estimatedCostMicroUsd: 10_000 } }], usageTotal: { estimatedCostMicroUsd: 10_000 } })
  })

  test('recognizes a retried export after one of its events aged out of the accepted window', async () => {
    configureUnstartedAssignedWorkItem()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage })
    let clock = new Date('2026-11-22T18:00:00.000Z')
    const telemetry = createCanonicalPublicAgentTelemetryService(() => clock)
    const old = usageExport(new Date(clock.getTime() - 7 * 86_400_000 + 1_000), 'laptop')
    const fresh = usageExport(new Date(clock.getTime() - 20_000), 'laptop')
    const body = { resourceLogs: [...readResourceLogs(old), ...readResourceLogs(fresh)] }
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, body))).toEqual({ rejectedRecords: 0, duplicate: false })
    // The response was lost and the exporter retries after the old event left the 7-day window.
    clock = new Date(clock.getTime() + 5_000)
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, body))).toEqual({ rejectedRecords: 1, duplicate: true })
    expect([...usage.buckets.values()].reduce((sum, bucket) => sum + bucket.inputTokens, 0)).toBe(200)
  })

  test('accepts usage from a member whose Enterprise write role is scoped to one Team', async () => {
    configureUnstartedAssignedWorkItem()
    const identity = new InMemoryEnterpriseIdentityClient()
    const readSnapshot = identity.getSnapshot.bind(identity)
    const at = '2026-11-23T00:00:00.000Z'
    identity.getSnapshot = async (requestedWorkspaceId) => ({
      ...await readSnapshot(requestedWorkspaceId),
      customRoles: [{
        workspaceId,
        roleId: 'custom:team-writer',
        name: 'Team writer',
        permissions: ['work-items.read', 'work-items.write'],
        guestAssignable: false,
        revision: 1,
        createdAt: at,
        updatedAt: at,
      }],
      roleAssignments: [{
        workspaceId,
        assignmentId: 'team-writer',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:team-writer',
        scope: { workspaceId, kind: 'team', targetId: 'core-team' },
        source: 'direct',
      }],
    })
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ enterpriseIdentity: identity, agentRunUsage: usage })
    const telemetry = createCanonicalPublicAgentTelemetryService()
    const body = usageExport(new Date(Date.now() - 20_000), 'laptop')
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, body))).toEqual({ rejectedRecords: 0, duplicate: false })
    expect(usage.buckets.size).toBe(1)
  })

  test('returns a telemetry export whose analytics write does not answer within the deadline', async () => {
    configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    /** Analytics sink whose event writes never finish, like a Firehose endpoint that stops answering. */
    class StalledEventSink extends InMemoryAgentTelemetryAnalyticsSink {
      /**
       * Never resolves.
       *
       * @returns A promise that stays pending.
       */
      override putEvents(): Promise<void> {
        return new Promise<void>(() => undefined)
      }
    }
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, agentTelemetryAnalytics: new StalledEventSink() })
    const telemetry = createCanonicalPublicAgentTelemetryService()
    const startedAt = Date.now()
    const body = usageExport(new Date(Date.now() - 20_000), 'laptop')
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, body))).toEqual({ rejectedRecords: 0, duplicate: false })
    // The totals are kept and the export returns after the analytics deadline.
    expect(Date.now() - startedAt).toBeLessThan(8_000)
    expect(usage.buckets.size).toBe(1)
  }, 15_000)

  test('attributes tool time and estimated waits to the run, across exports of the same session', async () => {
    const { store } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const held = createHeldRun('task-1', 'laptop')
    store.seed(held)
    const usage = new InMemoryAgentRunUsageStore()
    const analytics = new InMemoryAgentTelemetryAnalyticsSink()
    setTestAppDependencies({ agentRunUsage: usage, agentTelemetryAnalytics: analytics })
    const telemetry = createCanonicalPublicAgentTelemetryService()
    // The run started just now, so the session runs ahead of it within the accepted clock skew.
    const start = Date.now() + 10_000
    /**
     * Builds one log record of the session.
     *
     * @param offsetMs - Milliseconds after the start.
     * @param event - Event name.
     * @param attributes - Extra string attributes.
     * @returns OTLP `LogRecord`.
     */
    const record = (offsetMs: number, event: string, attributes: Record<string, string>) => ({
      timeUnixNano: `${BigInt(start + offsetMs) * 1_000_000n}`,
      body: { stringValue: `claude_code.${event}` },
      attributes: [
        { key: 'session.id', value: { stringValue: 'session-1' } },
        ...Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })),
      ],
    })
    /**
     * Wraps records in an export of the laptop instance.
     *
     * @param records - Log records.
     * @returns OTLP JSON export.
     */
    const exportOf = (records: unknown[]) => ({
      resourceLogs: [{
        resource: { attributes: [{ key: 'mukuroji.agent_instance', value: { stringValue: 'laptop' } }] },
        scopeLogs: [{ logRecords: records }],
      }],
    })
    const first = exportOf([
      record(0, 'api_request', { model: 'claude-sonnet-5-5', input_tokens: '10', duration_ms: '4000' }),
      record(6_000, 'tool_decision', { tool_name: 'Bash', decision: 'accept', source: 'user_temporary', prompt: 'secret prompt text' }),
      record(9_000, 'tool_result', { tool_name: 'Bash', success: 'true', duration_ms: '3000', tool_input: 'rm -rf secret' }),
      record(10_000, 'tool_result', { tool_name: 'mcp__github__get_issue', success: 'false', duration_ms: '500' }),
    ])
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, first))).toEqual({ rejectedRecords: 0, duplicate: false })
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, first))).toEqual({ rejectedRecords: 0, duplicate: true })
    // The prompt arrives in a later export; its wait is measured from the session's last event.
    const second = exportOf([record(70_000, 'user_prompt', { prompt_length: '12', prompt: 'secret prompt text' })])
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, second))).toEqual({ rejectedRecords: 0, duplicate: false })

    const history = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    const listed: unknown = await history.json()
    expect(listed).toMatchObject({
      items: [{
        runId: held.runId,
        usage: { aiDurationMs: 4_000, byModel: [{ model: 'claude-sonnet-5-5', aiDurationMs: 4_000, requestCount: 1 }] },
        activity: {
          toolCount: 2,
          toolDurationMs: 3_500,
          toolFailureCount: 1,
          tools: [
            { kind: 'builtin', name: 'Bash', count: 1, durationMs: 3_000, failureCount: 0 },
            { kind: 'mcp', name: 'github/get_issue', count: 1, durationMs: 500, failureCount: 1 },
          ],
          approvalWait: { count: 1, durationMs: 6_000 },
          promptWait: { count: 1, durationMs: 60_000 },
          hasMore: false,
        },
      }],
      activityTotal: { toolCount: 2, promptWait: { count: 1, durationMs: 60_000 } },
    })
    expect(JSON.stringify([...usage.activity.values(), ...usage.sessionCursors.keys()])).not.toContain('secret')
    expect(JSON.stringify([...usage.sessionCursors.keys()])).not.toContain('session-1')
    // The analytics store gets every export, with allowlisted values only (ADR 0118). The retry repeats
    // the first export's event IDs, so Athena keeps each event once.
    expect(analytics.events.map((row) => row.event_name)).toEqual([
      'api_request', 'tool_decision', 'tool_result', 'tool_result',
      'api_request', 'tool_decision', 'tool_result', 'tool_result',
      'user_prompt',
    ])
    expect(analytics.events.slice(4, 8).map((row) => row.event_id)).toEqual(analytics.events.slice(0, 4).map((row) => row.event_id))
    expect(analytics.events[0]).toMatchObject({
      model: 'claude-sonnet-5-5', input_tokens: 10, duration_ms: 4_000, instance_hash: held.instanceIdHash,
      session_hash: expect.stringMatching(/^[0-9a-f]{32}$/u), member_key: expect.stringMatching(/^[0-9a-f]{32}$/u),
    })
    expect(analytics.events[1]).toMatchObject({ decided_by_person: true })
    expect(analytics.events[3]).toMatchObject({ tool_kind: 'mcp', tool_name: 'github/get_issue', success: false, duration_ms: 500 })
    expect(new Set(analytics.events.map((row) => row.event_id)).size).toBe(5)
    const stored = JSON.stringify(analytics.events)
    for (const forbidden of ['secret', 'session-1', 'demo@example.com', workspaceId]) expect(stored).not.toContain(forbidden)

    // A run with more tools than one run lists still adds every tool to the Work Item total.
    const many = exportOf(Array.from({ length: 31 }, (_, index) =>
      record(80_000 + index, 'tool_result', { tool_name: `mcp__srv__t${index}`, success: 'true', duration_ms: String(100 + index) })))
    expect(await runWithTestAppDependencies(() => telemetry.ingestLogs(credential, many))).toEqual({ rejectedRecords: 0, duplicate: false })
    const wide: unknown = await (await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })).json()
    expect(wide).toMatchObject({ items: [{ activity: { toolCount: 33 } }], activityTotal: { toolCount: 33 } })
    if (!isRecord(wide) || !Array.isArray(wide.items) || !isRecord(wide.items[0]) || !isRecord(wide.items[0].activity)) throw new Error('unexpected body')
    expect(wide.items[0].activity.tools).toHaveLength(30)
  })

  test('refuses an export that is not an OTLP logs request', async () => {
    configureUnstartedAssignedWorkItem()
    const telemetry = createCanonicalPublicAgentTelemetryService()
    await expect(runWithTestAppDependencies(() => telemetry.ingestLogs(credential, { resourceLogs: 'x' }))).rejects.toMatchObject({ status: 400 })
  })
})

/**
 * Builds a usage bucket attributed to a run: its member's instance, some seconds after it started.
 *
 * @param run - Run the usage belongs to.
 * @param costMicroUsd - Estimated cost of the bucket.
 * @param offsetSeconds - Seconds after the run's start; buckets ten seconds apart are distinct.
 * @returns The bucket.
 */
function createUsageBucket(run: StoredAgentRun, costMicroUsd: number, offsetSeconds = 10) {
  return {
    bucketStart: formatUsageBucketStart(Date.parse(run.startedAt) + offsetSeconds * 1_000),
    instanceIdHash: run.instanceIdHash,
    model: 'claude-sonnet-5-5',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costMicroUsd,
    requestCount: 1,
    durationMs: 1_000,
  }
}

/**
 * Builds the usage row key of a run's bucket the given seconds after its start, as
 * {@link serveUsagePages} stores it.
 *
 * @param run - Run the usage belongs to.
 * @param offsetSeconds - Seconds after the run's start.
 * @param model - Model of the row; the model of the served pages by default.
 * @returns The sort key of that row.
 */
function usageRowKey(run: StoredAgentRun, offsetSeconds: number, model?: string): string {
  const bucket = createUsageBucket(run, 0, offsetSeconds)
  return agentUsageRecordKey(model === undefined ? bucket : { ...bucket, model })
}

/**
 * Builds a usage bucket of a run's instance at a given bucket start, for rows placed by a check's margin
 * bound instead of by the run's start.
 *
 * @param run - Run the usage belongs to.
 * @param bucketStart - Start of the usage bucket, as {@link formatUsageBucketStart} writes it.
 * @param costMicroUsd - Estimated cost of the bucket.
 * @param model - Model of the row; the model of {@link createUsageBucket} by default.
 * @returns The bucket.
 */
function usageBucketAt(run: StoredAgentRun, bucketStart: string, costMicroUsd: number, model?: string) {
  const bucket = createUsageBucket(run, costMicroUsd)
  return { ...bucket, bucketStart, ...(model === undefined ? {} : { model }) }
}

/**
 * Builds the checkpoint a check saves for a finished run whose whole settled range it read: at the
 * range's exclusive end, with the run's whole cost and no sort key (ADR 0149).
 *
 * @param run - Finished run the checkpoint belongs to.
 * @param costMicroUsd - Estimated cost of the run's whole range.
 * @param lateUsageSequence - The member's late usage sequence the check read; none by default.
 * @returns The checkpoint as the progress row holds it.
 */
function readToEndCheckpoint(run: StoredAgentRun, costMicroUsd: number, lateUsageSequence = 0) {
  const { until } = workItemAgentCostRunBucketRange(run)
  if (until === undefined) throw new Error('A run without an end is never read to the end of its range.')
  return { runId: run.runId, bucketStart: until, costMicroUsd, lateUsageSequence }
}

/**
 * A Bedrock inference-profile ARN, as a model ID long enough that a usage sort key with it is past the
 * length a checkpoint keeps.
 */
const arnModel = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0'

/** A Bedrock model ID that sorts before {@link arnModel} within one bucket and fits a checkpoint. */
const bedrockModel = 'anthropic.claude-sonnet-5-5'

/**
 * Reads the conditions a commit put on the canonical Work Item row, so a test can tell what the commit
 * requires the Work Item to still be.
 *
 * @param items - Transaction items of one commit.
 * @param workItemId - Work Item whose row the conditions name.
 * @returns Each condition's expression and the values it compares with, in the commit's order.
 */
function workItemRowConditions(items: readonly AgentRunTransactItem[], workItemId: string) {
  return items.flatMap((item) => {
    const check = item.ConditionCheck
    if (check?.Key?.['issueId'] !== workItemId) return []
    return [{
      ConditionExpression: check.ConditionExpression,
      ExpressionAttributeValues: check.ExpressionAttributeValues,
    }]
  })
}

/**
 * Saves Team Agent settings with an AI cost limit per Work Item directly in the store.
 *
 * @param store - Store that holds the settings.
 * @param workItemCostLimitMicroUsd - Limit in micro USD, or undefined for none.
 * @param overrides - Other settings to save with it.
 */
function limitTeamCost(
  store: InMemoryAgentRunStore,
  workItemCostLimitMicroUsd: number | undefined,
  overrides: Partial<ReturnType<typeof createDefaultAgentSettings>> = {},
) {
  store.state.settings.set(`${workspaceId}|core-team`, {
    ...createDefaultAgentSettings('core-team'), revision: 1, ...overrides,
    ...(workItemCostLimitMicroUsd === undefined ? {} : { workItemCostLimitMicroUsd }),
    updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
  })
}

/**
 * Runs a test with the audit table configured, so a new cost limit mark carries its announcement
 * and a manager's save carries its audit event.
 *
 * @param run - Test body.
 * @returns What the body returns.
 */
async function withAuditTable<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.AUDIT_EVENTS_TABLE_NAME
  process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
    else process.env.AUDIT_EVENTS_TABLE_NAME = previous
  }
}

/**
 * Records the events each cost limit mark commits with, whether the mark announces itself or a later
 * check makes good on an announcement the mark owed. The in-memory store does not apply writes of other
 * tables, so the test reads them as the store receives them.
 *
 * @param store - Store whose marks are watched.
 * @returns The announcing events, in commit order.
 */
function captureCostLimitAnnouncements(store: InMemoryAgentRunStore): Record<string, unknown>[] {
  const announcements: Record<string, unknown>[] = []
  /**
   * Reads the events a write committed, once it committed them.
   *
   * @param written - Whether the write's own condition held, so its items were written.
   * @param items - The writes committed with it.
   */
  const record = (written: boolean, items: readonly AgentRunTransactItem[] | undefined) => {
    // Only a write that was made announces anything: a transaction DynamoDB cancels, because the row's
    // own condition, the Work Item's generation check, or the check that a counted run is still active
    // failed, writes none of its items.
    if (!written) return
    for (const item of items ?? []) {
      if (isRecord(item.Put) && isRecord(item.Put.Item)) announcements.push(item.Put.Item)
    }
  }
  const mark = store.markWorkItemCostLimitReached.bind(store)
  store.markWorkItemCostLimitReached = async (...args: Parameters<typeof mark>) => {
    const placed = await mark(...args)
    record(placed === 'written', args[9])
    return placed
  }
  const announce = store.announceWorkItemCostLimitMark.bind(store)
  store.announceWorkItemCostLimitMark = async (...args: Parameters<typeof announce>) => {
    const cleared = await announce(...args)
    record(cleared === 'written', args[7])
    return cleared
  }
  return announcements
}

/**
 * Reads a number an update of the usage store sets or adds.
 *
 * @param values - The update's attribute values.
 * @param name - Value placeholder, such as `:costMicroUsd`.
 * @returns The number.
 */
function updateNumber(values: Record<string, unknown>, name: string): number {
  const value = values[name]
  if (typeof value !== 'number') throw new Error(`The update sets no number for ${name}.`)
  return value
}

/**
 * Reads a string an update of the usage store sets.
 *
 * @param values - The update's attribute values.
 * @param name - Value placeholder, such as `:bucketStart`.
 * @returns The string.
 */
function updateString(values: Record<string, unknown>, name: string): string {
  const value = values[name]
  if (typeof value !== 'string') throw new Error(`The update sets no string for ${name}.`)
  return value
}

/**
 * Serves runs' usage from the DynamoDB usage store over a fake client that answers a query like
 * DynamoDB: the rows of its key range in key order, after its start key, one row a page. It also applies
 * the usage updates and the late usage sequence update of an export's transactions, and answers the
 * strong read of that sequence.
 *
 * @param served - Each run with the cost of each of its pages, in key order.
 * @returns The usage queries the store sent, in order, the sort key of the row each page served, a
 * function that stores another row, as a later export would, the usage store, and a function that runs
 * work once while the next page is being served.
 */
function serveUsagePages(served: readonly { run: StoredAgentRun; pageCosts: readonly number[] }[]) {
  // Usage lives in the partition of the member who ran the agent, so every row carries that partition
  // and is found, ordered and resumed by it together with the sort key, as DynamoDB does.
  const rows = served
    .flatMap(({ run, pageCosts }) => pageCosts.map((costMicroUsd, index) => ({
      memberKey: run.assigneeUserId, bucket: createUsageBucket(run, costMicroUsd, 20 + index * 10),
    })))
    .map(({ memberKey, bucket }) => ({
      ...bucket, directoryTeamId: agentUsagePartition(workspaceId, memberKey), recordKey: agentUsageRecordKey(bucket),
    }))
  const queries: Record<string, unknown>[] = []
  const servedKeys: string[] = []
  /** Runs once, after the next page is taken and before it is returned, as a racing export would. */
  let afterPage: ((recordKey: string) => Promise<void>) | undefined
  /** Late usage sequence rows by partition. */
  const sequences = new Map<string, Record<string, unknown>>()
  /**
   * Applies one update of an export's transaction: a usage row's additions or the late usage sequence.
   *
   * @param partition - Partition of the updated row.
   * @param recordKey - Sort key of the updated row.
   * @param values - The update's attribute values.
   */
  const applyUpdate = (partition: string, recordKey: string, values: Record<string, unknown>) => {
    if (values[':one'] !== undefined) {
      const sequence = sequences.get(partition)?.lateUsageSequence
      sequences.set(partition, {
        entityType: values[':entityType'], workspaceId: values[':workspaceId'], memberKey: values[':memberKey'],
        lateUsageSequence: (typeof sequence === 'number' ? sequence : 0) + updateNumber(values, ':one'),
      })
      return
    }
    const added = {
      bucketStart: updateString(values, ':bucketStart'),
      instanceIdHash: updateString(values, ':instanceIdHash'),
      model: updateString(values, ':model'),
      inputTokens: updateNumber(values, ':inputTokens'),
      outputTokens: updateNumber(values, ':outputTokens'),
      cacheReadTokens: updateNumber(values, ':cacheReadTokens'),
      cacheCreationTokens: updateNumber(values, ':cacheCreationTokens'),
      costMicroUsd: updateNumber(values, ':costMicroUsd'),
      requestCount: updateNumber(values, ':requestCount'),
      durationMs: updateNumber(values, ':durationMs'),
      directoryTeamId: partition,
      recordKey,
    }
    const saved = rows.find((row) => row.directoryTeamId === partition && row.recordKey === recordKey)
    if (saved === undefined) {
      rows.push(added)
      return
    }
    saved.inputTokens += added.inputTokens
    saved.outputTokens += added.outputTokens
    saved.cacheReadTokens += added.cacheReadTokens
    saved.cacheCreationTokens += added.cacheCreationTokens
    saved.costMicroUsd += added.costMicroUsd
    saved.requestCount += added.requestCount
    saved.durationMs += added.durationMs
  }
  const client: AgentRunUsageDocumentClient = {
    /**
     * Answers a query with the first row of its key range after its start key, applies a transaction's
     * updates, and reads a late usage sequence row.
     *
     * @param command - Command the store sends.
     * @returns The page, the row read, or an empty answer to any other command.
     */
    async send(command) {
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          const { directoryTeamId, recordKey } = item.Update?.Key ?? {}
          if (typeof directoryTeamId !== 'string' || typeof recordKey !== 'string') continue
          applyUpdate(directoryTeamId, recordKey, item.Update?.ExpressionAttributeValues ?? {})
        }
        return {}
      }
      if (command instanceof GetCommand) {
        const { directoryTeamId } = command.input.Key ?? {}
        const item = typeof directoryTeamId === 'string' ? sequences.get(directoryTeamId) : undefined
        return item === undefined ? {} : { Item: { ...item } }
      }
      if (!('KeyConditionExpression' in command.input)) return {}
      queries.push({ ...command.input })
      const values: Record<string, unknown> = command.input.ExpressionAttributeValues ?? {}
      const startKey: Record<string, unknown> = command.input.ExclusiveStartKey ?? {}
      const { ':from': from, ':until': until, ':partition': partition } = values
      if (typeof from !== 'string' || typeof until !== 'string') throw new Error('The query names no key range.')
      if (typeof partition !== 'string') throw new Error('The query names no partition.')
      // A page is resumed by the whole key, so a start key of another partition would read another
      // member's rows: DynamoDB rejects it, and so does this.
      if (startKey.recordKey !== undefined && startKey.directoryTeamId !== partition) {
        throw new Error('The start key names another partition.')
      }
      const after = typeof startKey.recordKey === 'string' ? startKey.recordKey : undefined
      // DynamoDB orders and resumes by the UTF-8 bytes of the sort key, which a model name with a
      // character outside the basic multilingual plane orders differently from JavaScript's own order.
      const [row, ...rest] = rows
        .filter((candidate) => candidate.directoryTeamId === partition &&
          compareAgentUsageRecordKeys(candidate.recordKey, from) >= 0 &&
          compareAgentUsageRecordKeys(candidate.recordKey, until) <= 0 &&
          (after === undefined || compareAgentUsageRecordKeys(candidate.recordKey, after) > 0))
        .sort((left, right) => compareAgentUsageRecordKeys(left.recordKey, right.recordKey))
      if (row === undefined) return { Items: [] }
      servedKeys.push(row.recordKey)
      const page = {
        Items: [{ ...row }],
        ...(rest.length > 0 ? { LastEvaluatedKey: { directoryTeamId: partition, recordKey: row.recordKey } } : {}),
      }
      const served = afterPage
      afterPage = undefined
      await served?.(row.recordKey)
      return page
    },
  }
  const usage = new DynamoDbAgentRunUsageStore(client, 'DeveloperPlatformTable')
  setTestAppDependencies({ agentRunUsage: usage })
  /**
   * Stores one more usage row, as a later export would.
   *
   * @param bucket - Usage bucket of the row.
   * @param memberKey - Member whose partition holds the row; the assignee of the Work Item's runs by
   * default.
   * @returns The row's sort key.
   */
  const addRow = (bucket: ReturnType<typeof createUsageBucket>, memberKey = 'demo@example.com') => {
    const recordKey = agentUsageRecordKey(bucket)
    rows.push({ ...bucket, directoryTeamId: agentUsagePartition(workspaceId, memberKey), recordKey })
    return recordKey
  }
  /**
   * Runs work once, after the next page is taken and before the store receives it.
   *
   * @param work - Work to run, given the sort key of the page's row.
   */
  const onNextPage = (work: (recordKey: string) => Promise<void>) => {
    afterPage = work
  }
  return { queries, servedKeys, addRow, usage, onNextPage }
}

/**
 * Reads the first bucket start of a usage query's key range.
 *
 * @param query - Query input the usage store sent.
 * @returns The `:from` value of the query.
 */
function queryFrom(query: Record<string, unknown>): string {
  const values = query.ExpressionAttributeValues
  const from = typeof values === 'object' && values !== null && ':from' in values ? values[':from'] : undefined
  if (typeof from !== 'string') throw new Error('The query names no key range.')
  return from
}

/**
 * Reads the sort key a usage query continues after.
 *
 * @param query - Query input the usage store sent.
 * @returns The record key of its `ExclusiveStartKey`, or undefined when it starts at the range's first row.
 */
function queryStartKey(query: Record<string, unknown>): string | undefined {
  const startKey = query.ExclusiveStartKey
  if (typeof startKey !== 'object' || startKey === null || !('recordKey' in startKey)) return undefined
  const recordKey = startKey.recordKey
  return typeof recordKey === 'string' ? recordKey : undefined
}

/**
 * Answers nothing until the caller's deadline gives the read up, like a DynamoDB request the SDK aborts
 * while it is in flight. Without a signal it never answers, so a read the deadline does not reach stalls
 * the test instead of passing it.
 *
 * @param signal - Deadline the read was given, if any.
 * @returns Never; it rejects with the signal's own reason once it is aborted.
 */
async function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return await new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

describe('Work Item AI cost limit (ADR 0149)', () => {
  /** Transactions fake that answers every mutation with an idempotency receipt write. */
  const transactions = {
    /**
     * Returns the idempotency receipt write of the mutation.
     *
     * @returns The receipt write.
     */
    async prepareIdempotencyCompletionTransactWrite() {
      return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
    },
  }

  /**
   * Configures the Work Item with an earlier paused run of the caller that spent the given cost.
   *
   * @param spentMicroUsd - Estimated cost of the earlier run.
   * @param statusCategory - Status category of the Work Item.
   * @returns The store, the usage store, the earlier run, the creation generations the Work Item
   * updates fenced, and the fake directory options.
   */
  async function configureSpentWorkItem(spentMicroUsd: number, statusCategory: 'unstarted' | 'started' = 'unstarted') {
    const { store, fencedGenerations, projectOptions } = configureUnstartedAssignedWorkItem({ statusCategory })
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    const started = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: new Date(Date.now() - 8 * 3_600_000),
    })
    // Seven hours leave room for more usage buckets than one run list read returns.
    const earlier = finishAgentRun(started, 'paused', 'agent', new Date(Date.now() - 3_600_000))
    store.seed(earlier)
    await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'spent', [createUsageBucket(earlier, spentMicroUsd)])
    return { store, usage, earlier, fencedGenerations, projectOptions }
  }

  /**
   * Starts a run on the Work Item from another instance.
   *
   * @param key - Idempotency key.
   * @returns The start response.
   */
  function start(key: string) {
    const service = createCanonicalPublicAgentRunService()
    return runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-2',
      }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
  }

  /**
   * Reads the Work Items the agent context reports as cost-limited.
   *
   * @returns Their IDs.
   */
  async function costLimitedWorkItemIds() {
    const service = createCanonicalPublicAgentRunService()
    return (await runWithTestAppDependencies(() => service.getContext(credential, 'core-team'))).costLimitedWorkItemIds
  }

  /**
   * Seeds an active run of the caller on the Work Item, started after the earlier run finished.
   *
   * @param store - Store that holds the runs.
   * @param minutesAgo - Minutes since the run started, under the hour since the earlier run finished.
   * @returns The run.
   */
  function seedActiveRun(store: InMemoryAgentRunStore, minutesAgo: number): StoredAgentRun {
    const run = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 3,
      leaseMinutes: 30,
      now: new Date(Date.now() - minutesAgo * 60_000),
    })
    store.seed(run)
    return run
  }

  /**
   * Checks the Work Item's AI cost against the Team limit now, as after a report.
   *
   * @param store - Store that holds the Team settings.
   * @param now - Time of the check; the margin bound is taken from it. Now by default.
   * @param signal - Stops the count's reads once aborted, like the deadline of a report or a start.
   * @returns How the cost compares with the limit.
   */
  async function checkCost(store: InMemoryAgentRunStore, now = new Date(), signal?: AbortSignal) {
    const settings = await store.getSettings(workspaceId, 'core-team')
    return (await runWithTestAppDependencies(() =>
      markWorkItemAgentCostLimitWhenReached(workspaceId, 'core-team', {
        workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com',
      }, settings, now, signal))).check
  }

  test('refuses a start once the cost reached the Team limit, names no amount, and lists the Work Item in the agent context', async () => {
    const { store } = await configureSpentWorkItem(5_000_000)
    limitTeamCost(store, 5_000_000)
    expect(await costLimitedWorkItemIds()).toEqual([])
    const refusal = await start('at-limit').catch((error: unknown) => error)
    expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409, pointer: '/workItemId' })
    expect(refusal instanceof Error ? refusal.message : '').not.toMatch(/\d/)
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('lists a marked Work Item only to callers who can view the Project it is in now', async () => {
    const { store, projectOptions } = await configureSpentWorkItem(5_000_000)
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    projectOptions.detailAssignedProjectIds = { 'task-2': 'secret' }
    limitTeamCost(store, 5_000_000)
    await expect(start('marked-in-project')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
    await store.markWorkItemCostLimitReached(workspaceId, 'core-team', 'task-2', workItemGeneration, undefined, 'secret', 5_000_000, new Date())
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'viewer' }, { projectId: 'secret', role: 'viewer' }]
    expect(await costLimitedWorkItemIds()).toEqual(['task-1', 'task-2'])

    // A Team viewer who cannot view Refero is not told about its Work Item.
    projectOptions.projectAccesses = [{ projectId: 'secret', role: 'viewer' }]
    expect(await costLimitedWorkItemIds()).toEqual(['task-2'])
  })

  test('follows a marked Work Item into another Project at once, before any check records the move', async () => {
    const { store, projectOptions } = await configureSpentWorkItem(5_000_000)
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    limitTeamCost(store, 5_000_000)
    await expect(start('marked-before-move')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
    projectOptions.projectAccesses = [{ projectId: 'secret', role: 'viewer' }]
    expect(await costLimitedWorkItemIds()).toEqual([])

    // The mark still records Refero, but the list reads the Work Item as it is now.
    projectOptions.detailAssignedProjectIds = { 'task-1': 'secret' }
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'viewer' }]
    expect(await costLimitedWorkItemIds()).toEqual([])
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ projectId: 'refero' })

    // The next check brings the recorded Project up to date without reading the runs again.
    const settings = await store.getSettings(workspaceId, 'core-team')
    expect((await runWithTestAppDependencies(() =>
      markWorkItemAgentCostLimitWhenReached(workspaceId, 'core-team', {
        workItemId: 'task-1', generation: workItemGeneration, projectId: 'secret', assigneeUserId: 'demo@example.com',
      }, settings, new Date()))).check).toBe('reached')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ projectId: 'secret', reachedLimitMicroUsd: 5_000_000 })
  })

  test('returns the Team limit in the Web settings only to those who can save them; a save keeps it unless it sends null', async () => {
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
    const viewer = configureUnstartedAssignedWorkItem({ role: 'viewer' })
    limitTeamCost(viewer.store, 5_000_000)
    const hidden: unknown = await (await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })).json()
    expect(hidden).toMatchObject({ canManage: false, leaseMinutes: 30 })
    expect(hidden).not.toHaveProperty('workItemCostLimitMicroUsd')

    const manager = configureUnstartedAssignedWorkItem({ role: 'manager' })
    limitTeamCost(manager.store, 5_000_000)
    expect(await (await app.request('http://localhost/api/teams/core-team/agent-settings', { headers })).json())
      .toMatchObject({ canManage: true, workItemCostLimitMicroUsd: 5_000_000 })
    // The panel saves every setting it read, the limit included, so a manager's save keeps it.
    const saved = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'keep-cost-limit' },
      body: JSON.stringify({ expectedRevision: 1, leaseMinutes: 20, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, workItemCostLimitMicroUsd: 5_000_000 }),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ revision: 2, leaseMinutes: 20, workItemCostLimitMicroUsd: 5_000_000, canManage: true })
    expect(manager.store.state.settings.get(`${workspaceId}|core-team`)).toMatchObject({ workItemCostLimitMicroUsd: 5_000_000 })

    /**
     * Saves the Team settings with one more revision and returns the saved limit.
     *
     * @param expectedRevision - Revision the save was edited from.
     * @param limit - Fields of the body about the limit.
     * @returns Saved limit, if any.
     */
    const saveWith = async (expectedRevision: number, limit: Record<string, number | null>): Promise<number | undefined> => {
      const response = await app.request('http://localhost/api/teams/core-team/agent-settings', {
        method: 'PUT',
        headers: { ...headers, 'Idempotency-Key': `cost-limit-${expectedRevision}` },
        body: JSON.stringify({ expectedRevision, leaseMinutes: 20, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, ...limit }),
      })
      expect(response.status).toBe(200)
      return manager.store.state.settings.get(`${workspaceId}|core-team`)?.workItemCostLimitMicroUsd
    }
    // A client that does not know the limit omits it, and the save keeps it.
    expect(await saveWith(2, {})).toBe(5_000_000)
    // A number replaces it, and null removes it.
    expect(await saveWith(3, { workItemCostLimitMicroUsd: 7_000_000 })).toBe(7_000_000)
    // A retry of the save that omitted the limit still replays once another save changed the limit.
    const retried = await app.request('http://localhost/api/teams/core-team/agent-settings', {
      method: 'PUT',
      headers: { ...headers, 'Idempotency-Key': 'cost-limit-2' },
      body: JSON.stringify({ expectedRevision: 2, leaseMinutes: 20, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false }),
    })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toMatchObject({ revision: 3, workItemCostLimitMicroUsd: 5_000_000 })
    // A key is matched on whether its save sent the limit: a same-key request that omits the limit the save sent,
    // or sends the limit the save omitted, is a different save even when the value is the one committed.
    /**
     * Reuses the key of an earlier save for a request with these limit fields.
     *
     * @param expectedRevision - Revision of the earlier save, which also names its key.
     * @param limit - Fields of the body about the limit.
     * @returns Status of the response.
     */
    const reused = async (expectedRevision: number, limit: Record<string, number>): Promise<number> =>
      (await app.request('http://localhost/api/teams/core-team/agent-settings', {
        method: 'PUT',
        headers: { ...headers, 'Idempotency-Key': `cost-limit-${expectedRevision}` },
        body: JSON.stringify({ expectedRevision, leaseMinutes: 20, allowTakeoverAfterLeaseExpiry: false, requireOriginReview: false, ...limit }),
      })).status
    expect(await saveWith(4, { workItemCostLimitMicroUsd: 9_000_000 })).toBe(9_000_000)
    expect(await reused(3, {})).toBe(409)
    expect(await reused(2, { workItemCostLimitMicroUsd: 5_000_000 })).toBe(409)
    expect(await reused(3, { workItemCostLimitMicroUsd: 7_000_000 })).toBe(200)
    expect(await saveWith(5, { workItemCostLimitMicroUsd: null })).toBeUndefined()
    expect(await saveWith(6, {})).toBeUndefined()
  })

  test('leaves a deleted Work Item\'s mark, runs, and saved progress out of the check of the one that took its ID', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // A Work Item ID is reusable, so these belong to the Work Item that held this ID before it was
    // deleted: a run of that Work Item, usage of that run at the Team limit, saved progress that holds
    // its whole cost, and the mark the check placed on it. The run is told apart by the creation
    // generation it recorded, not by its start: it started an hour after the Work Item under the ID now
    // was created, as a clock that ran behind the create would stamp it, so a check that compared the
    // two times would count its cost here.
    const deletedGeneration: WorkItemGeneration = {
      createdAt: new Date(Date.parse(workItemCreatedAt) - 2 * 3_600_000).toISOString(),
    }
    const startedAt = new Date(Date.parse(workItemCreatedAt) + 3_600_000)
    const started = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration: deletedGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: startedAt,
    })
    const deletedRun = finishAgentRun(started, 'paused', 'agent', new Date(startedAt.getTime() + 600_000))
    store.seed(deletedRun)
    await usage.recordBatch(workspaceId, deletedRun.assigneeUserId, 'deleted', [createUsageBucket(deletedRun, 5_000_000)])
    await store.saveWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1', deletedGeneration, [{
      runId: deletedRun.runId, bucketStart: agentUsageRunBucketRange(deletedRun).until ?? '', costMicroUsd: 5_000_000, lateUsageSequence: 0,
    }], 0, new Date())
    await store.markWorkItemCostLimitReached(workspaceId, 'core-team', 'task-1', deletedGeneration, undefined, 'refero', 5_000_000, new Date())
    limitTeamCost(store, 5_000_000)

    // The mark names the Work Item it was placed on, so it refuses nothing here and is not announced.
    expect(await costLimitedWorkItemIds()).toEqual([])
    expect(await checkCost(store)).toBe('under')
    expect((await start('reused-id')).run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    // The check read nothing of the predecessor, so it replaced its mark with nothing and left its
    // progress for its own first checkpoint to overwrite.
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration: deletedGeneration })

    // Once the successor's own cost reaches the limit, its mark replaces the predecessor's and refuses
    // the next run; a late mark write of the predecessor cannot undo it.
    store.state.claims.delete(`${workspaceId}|core-team|task-1`)
    const own = seedActiveRun(store, 10)
    await usage.recordBatch(workspaceId, own.assigneeUserId, 'own', [createUsageBucket(own, 5_000_000)])
    expect(await checkCost(store)).toBe('newly-reached')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration })
    await store.markWorkItemCostLimitReached(workspaceId, 'core-team', 'task-1', deletedGeneration, deletedGeneration, 'refero', 9_000_000, new Date())
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration })
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })


  test('tells a Work Item created again in the same millisecond from the one it replaced by the key', async () => {
    const { store, fencedGenerations, projectOptions } = configureUnstartedAssignedWorkItem()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // The Work Item under this ID was deleted and created again in the same millisecond, so the two
    // creations share a creation time and only their keys tell them apart. A key is allocated at every
    // create and never reused, so the Work Item here is the successor (ADR 0149).
    const predecessor: WorkItemGeneration = { createdAt: workItemCreatedAt, key: 'CORE-1' }
    projectOptions.detailKeys = { 'task-1': 'CORE-2' }
    configureFakeProjectClients(true, projectOptions)
    const successor: WorkItemGeneration = { createdAt: workItemCreatedAt, key: 'CORE-2' }
    const startedAt = new Date(Date.now() - 2 * 3_600_000)
    const deletedRun = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration: predecessor,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: startedAt,
    }), 'paused', 'agent', new Date(startedAt.getTime() + 600_000))
    store.seed(deletedRun)
    await usage.recordBatch(workspaceId, deletedRun.assigneeUserId, 'deleted', [createUsageBucket(deletedRun, 5_000_000)])
    await store.markWorkItemCostLimitReached(workspaceId, 'core-team', 'task-1', predecessor, undefined, 'refero', 5_000_000, new Date())
    limitTeamCost(store, 5_000_000)

    // Neither the predecessor's mark nor the cost of its run is the successor's, though both creations
    // carry one creation time, so the start is let through and announced as under the limit.
    expect(await costLimitedWorkItemIds()).toEqual([])
    expect(await checkCost(store)).toBe('under')
    const started = await start('same-instant-successor')
    expect(started.run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    // The run records the generation the start read, and the commit fences it, so a start let through on
    // the successor's cost cannot land on a third creation under this ID.
    expect(fencedGenerations).toEqual([successor])
    expect(store.state.runs.get(`${workspaceId}|core-team|${started.run.runId}`))
      .toMatchObject({ workItemGeneration: successor })

    // A third creation under this ID, in the same millisecond again, takes the Work Item while the next
    // start runs, so the commit finds a key the start never read and is refused.
    store.state.claims.delete(`${workspaceId}|core-team|task-1`)
    const { store: replaced, fencedGenerations: replacedFences, projectOptions: replacedOptions } =
      configureUnstartedAssignedWorkItem({
        /** Creates the Work Item again under the same ID, after the start read the one before it. */
        beforeCommit() {
          replacedOptions.detailKeys = { 'task-1': 'CORE-3' }
        },
      })
    replacedOptions.detailKeys = { 'task-1': 'CORE-2' }
    configureFakeProjectClients(true, replacedOptions)
    await expect(start('same-instant-replaced')).rejects.toMatchObject({
      category: 'conflict',
      message: 'The Agent Run claim changed during the request. Reload the task and retry.',
    })
    expect(replacedFences).toEqual([successor])
    expect(replaced.state.claims.size).toBe(0)
    expect(replaced.state.runs.size).toBe(0)
  })

  test('counts a run of the Work Item\'s own generation that started before the Work Item was created', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // The create and the start are stamped by two Lambdas, so a start whose clock ran behind carries a
    // time before the Work Item's own creation. The run recorded the generation it claimed, so its cost
    // is this Work Item's and the listing does not stop at it.
    const startedAt = new Date(Date.parse(workItemCreatedAt) - 3_600_000)
    const behind = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: startedAt,
    }), 'paused', 'agent', new Date(startedAt.getTime() + 600_000))
    store.seed(behind)
    await usage.recordBatch(workspaceId, behind.assigneeUserId, 'behind', [createUsageBucket(behind, 5_000_000)])
    limitTeamCost(store, 5_000_000)

    expect(await checkCost(store)).toBe('newly-reached')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration })
    expect(await start('started-before-create').catch((error: unknown) => error))
      .toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
  })

  /**
   * Seeds the rows of a Work Item that was deleted and created again under the same ID while a check of
   * the deleted one ran: a finished run of the deleted generation whose usage reaches the Team limit, and
   * the successor's own mark and progress, which such a check must leave as they are.
   *
   * @param store - Store that holds the runs, the mark, and the saved progress.
   * @param usage - Usage store the deleted run's cost is recorded in.
   * @returns Creation generation of the deleted Work Item, which the check counts for.
   */
  async function seedDeletedGenerationAtLimit(
    store: InMemoryAgentRunStore,
    usage: InMemoryAgentRunUsageStore,
  ): Promise<WorkItemGeneration> {
    const deletedGeneration: WorkItemGeneration = {
      createdAt: new Date(Date.parse(workItemCreatedAt) - 2 * 3_600_000).toISOString(),
    }
    const startedAt = new Date(Date.parse(workItemCreatedAt) - 3_600_000)
    const deletedRun = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration: deletedGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: startedAt,
    }), 'paused', 'agent', new Date(startedAt.getTime() + 600_000))
    store.seed(deletedRun)
    await usage.recordBatch(workspaceId, deletedRun.assigneeUserId, 'deleted', [createUsageBucket(deletedRun, 5_000_000)])
    await store.markWorkItemCostLimitReached(workspaceId, 'core-team', 'task-1', workItemGeneration, undefined, 'refero', 6_000_000, new Date())
    await store.saveWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1', workItemGeneration, [], 0, new Date())
    return deletedGeneration
  }

  /**
   * Replaces the cost-limit writes of an in-memory store so each write records the condition check it
   * carried on the canonical Work Item row. The store holds no Work Items, so it cannot evaluate such a
   * check itself; with `refuseChecks` a write that carries one writes nothing instead, as DynamoDB
   * cancels a transaction whose `ConditionCheck` fails.
   *
   * @param store - Store whose cost-limit writes are replaced.
   * @param options - Whether a write that carries a check is refused.
   * @returns The condition check each mark write and each progress save carried, in the order they ran;
   * a progress save of the Work Item's own generation carries none, and so does a mark that announces
   * nothing.
   */
  function captureCostWriteGenerationChecks(store: InMemoryAgentRunStore, options: {
    /** Whether a write that carries a condition check writes nothing, as a cancelled transaction does. */
    refuseChecks: boolean
  }): {
    /** Condition check of each mark write. */
    markChecks: Array<AgentRunTransactItem | undefined>
    /** Writes each mark was committed with, such as the event that announces it. */
    markExtraItems: Array<readonly AgentRunTransactItem[]>
    /** Condition check of each progress save. */
    progressChecks: Array<AgentRunTransactItem | undefined>
  } {
    const markChecks: Array<AgentRunTransactItem | undefined> = []
    const markExtraItems: Array<readonly AgentRunTransactItem[]> = []
    const progressChecks: Array<AgentRunTransactItem | undefined> = []
    const mark = store.markWorkItemCostLimitReached.bind(store)
    const save = store.saveWorkItemCostReadProgress.bind(store)
    store.markWorkItemCostLimitReached = async (...args: Parameters<typeof mark>) => {
      const check = args[8]
      markChecks.push(check)
      markExtraItems.push(args[9] ?? [])
      if (check !== undefined && options.refuseChecks) return 'generation-not-confirmed'
      return await mark(...args)
    }
    store.saveWorkItemCostReadProgress = async (...args: Parameters<typeof save>) => {
      const check = args[7]
      progressChecks.push(check)
      if (check !== undefined && options.refuseChecks) return 'generation-not-confirmed'
      return await save(...args)
    }
    return { markChecks, markExtraItems, progressChecks }
  }

  test('leaves the mark and the progress of the Work Item that took an ID alone when a check of the deleted one writes', async () => {
    await withAuditTable(async () => {
      const { store } = configureUnstartedAssignedWorkItem()
      const usage = new InMemoryAgentRunUsageStore()
      setTestAppDependencies({ agentRunUsage: usage, transactions })
      // The Work Item this check reads was deleted and created again under the same ID while the check
      // ran, so the generation it counts for is no longer the Work Item's own, and the mark and the
      // progress it reads are the successor's.
      const deletedGeneration = await seedDeletedGenerationAtLimit(store, usage)
      const { markChecks, markExtraItems, progressChecks } = captureCostWriteGenerationChecks(store, { refuseChecks: true })
      const announcements = captureCostLimitAnnouncements(store)
      limitTeamCost(store, 5_000_000)

      // The deleted Work Item's own runs still reach the limit, so the check would write both rows, and it
      // reports the limit as already reached because its own write was not confirmed.
      const settings = await store.getSettings(workspaceId, 'core-team')
      expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(
        workspaceId, 'core-team',
        { workItemId: 'task-1', generation: deletedGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
        settings, new Date(),
      ))).check).toBe('reached')
      // Each write across generations commits with a condition check that asserts the canonical Work Item
      // row still carries the generation the check counted for, so the successor's rows keep their values.
      // The whole check is compared: a check of the Work Item of this ID in another Team, or one that
      // compares another attribute, guards the wrong row and is no fence at all.
      const expectedCheck = {
        TableName: 'mukuroji-team-issues-local',
        Key: { directoryTeamId: `${workspaceId}#team#core-team`, issueId: 'task-1' },
        ConditionExpression: 'createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
        ExpressionAttributeNames: { '#key': 'key' },
        ExpressionAttributeValues: { ':expectedCreatedAt': deletedGeneration.createdAt },
      }
      expect(progressChecks.map((check) => check?.ConditionCheck)).toEqual([expectedCheck])
      expect(markChecks.map((check) => check?.ConditionCheck)).toEqual([expectedCheck])
      // The mark carries the event that announces it in the same transaction as that check, so a check
      // the Work Item's generation cancelled leaves the row and tells nobody.
      expect(markExtraItems).toHaveLength(1)
      expect(markExtraItems[0]).toHaveLength(1)
      expect(announcements).toEqual([])
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ reachedLimitMicroUsd: 6_000_000, workItemGeneration, projectId: 'refero' })
      expect(await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))
        .toEqual({ revision: 1, workItemGeneration, runs: [] })
    })
  })

  test('writes both rows in one conditional write when the check reads its own generation and announces nothing', async () => {
    const { store } = configureUnstartedAssignedWorkItem()
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // The mark and the progress this check reads are its own generation's, and this deploy has no audit
    // table (as when nobody is to be told), so the mark announces nothing and neither write needs a transaction with the canonical Work
    // Item row: a mark of another generation that lands on a successor's row limits nobody.
    const own = seedActiveRun(store, 10)
    await usage.recordBatch(workspaceId, own.assigneeUserId, 'own', [createUsageBucket(own, 5_000_000)])
    const { markChecks, progressChecks } = captureCostWriteGenerationChecks(store, { refuseChecks: true })
    limitTeamCost(store, 5_000_000)

    const settings = await store.getSettings(workspaceId, 'core-team')
    expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(),
    ))).check).toBe('newly-reached')
    expect(markChecks).toEqual([undefined])
    expect(progressChecks).toEqual([undefined])

    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration, projectId: 'refero' })
  })

  test('commits a mark of its own generation with the canonical Work Item row whenever it announces', async () => {
    await withAuditTable(async () => {
      const { store } = configureUnstartedAssignedWorkItem()
      const usage = new InMemoryAgentRunUsageStore()
      setTestAppDependencies({ agentRunUsage: usage, transactions })
      // The row carries no mark and the check reads the Work Item's own generation, so the mark's own
      // condition would hold on the row of a Work Item created under this ID while the check ran. The
      // announcement must not reach that successor's assignee and managers, so the transaction carries
      // the condition check as well: the mark is sent as update, check, and event.
      const own = seedActiveRun(store, 10)
      await usage.recordBatch(workspaceId, own.assigneeUserId, 'own', [createUsageBucket(own, 5_000_000)])
      const { markChecks, markExtraItems, progressChecks } = captureCostWriteGenerationChecks(store, { refuseChecks: false })
      const announcements = captureCostLimitAnnouncements(store)
      limitTeamCost(store, 5_000_000)

      const settings = await store.getSettings(workspaceId, 'core-team')
      expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(
        workspaceId, 'core-team',
        { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
        settings, new Date(),
      ))).check).toBe('newly-reached')
      expect(workItemRowConditions(markChecks.flatMap((check) => check === undefined ? [] : [check]), 'task-1')).toEqual([{
        ConditionExpression: 'createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
        ExpressionAttributeValues: { ':expectedCreatedAt': workItemCreatedAt },
      }])
      expect(markExtraItems).toHaveLength(1)
      expect(markExtraItems[0]).toHaveLength(1)
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ eventType: 'agent-run.cost-limit-reached', metadata: { issueId: 'task-1' } })
      // The progress save announces nothing and stays within this generation, so it is still the single
      // conditional update every ordinary check sends.
      expect(progressChecks).toEqual([undefined])

      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration, projectId: 'refero' })
    })
  })

  test('leaves no mark and tells nobody when the Work Item was replaced while a check of its own generation announced', async () => {
    await withAuditTable(async () => {
      const { store } = configureUnstartedAssignedWorkItem()
      const usage = new InMemoryAgentRunUsageStore()
      setTestAppDependencies({ agentRunUsage: usage, transactions })
      // The Work Item was deleted and created again under this ID while the check ran, so the condition
      // check cancels the whole transaction: the successor's row keeps no mark of runs that were not its
      // own, and nobody is told of a limit they never reached. The next check of the successor marks it
      // if its own runs reach the limit.
      const own = seedActiveRun(store, 10)
      await usage.recordBatch(workspaceId, own.assigneeUserId, 'own', [createUsageBucket(own, 5_000_000)])
      const { markChecks } = captureCostWriteGenerationChecks(store, { refuseChecks: true })
      const announcements = captureCostLimitAnnouncements(store)
      limitTeamCost(store, 5_000_000)

      const settings = await store.getSettings(workspaceId, 'core-team')
      expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(
        workspaceId, 'core-team',
        { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
        settings, new Date(),
      ))).check).toBe('reached')
      expect(markChecks.filter((check) => check !== undefined)).toHaveLength(1)
      expect(announcements).toEqual([])
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    })
  })

  test('commits a start only while the Work Item is still the generation it read', async () => {
    const { store, fencedGenerations } = await configureSpentWorkItem(5_000_000)
    limitTeamCost(store, 5_000_001)
    // The start's own Work Item update carries the fence, since the update and the claim commit together.
    const started = await start('start-generation')
    expect(started.run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(fencedGenerations).toEqual([workItemGeneration])
    expect(store.state.runs.get(`${workspaceId}|core-team|${started.run.runId}`)).toMatchObject({ workItemGeneration })
  })

  test('commits a resume and a take over only while the Work Item is still the generation they read', async () => {
    const { store, earlier } = await configureSpentWorkItem(5_000_000, 'started')
    limitTeamCost(store, 5_000_001, { allowTakeoverAfterLeaseExpiry: true })
    const committed: AgentRunTransactItem[][] = []
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      committed.push([...items])
      return await commit(items, fenceItemCount)
    }
    const service = createCanonicalPublicAgentRunService()

    // The run records the generation the resume read, and the cost it was let through on was counted for
    // that generation, so the commit must still find it: a Work Item deleted and created again under
    // this ID starts at revision 1, which the revision alone cannot tell from the Work Item that was read.
    const resumed = await runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'resume', idempotencyKey: 'resume-generation' },
      { credentialId: 'agent-key', idempotencyKey: 'resume-generation', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    expect(resumed.run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(workItemRowConditions(committed[0] ?? [], 'task-1')).toEqual([{
      ConditionExpression: 'revision = :expectedRevision AND createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
      ExpressionAttributeValues: { ':expectedRevision': 1, ':expectedCreatedAt': workItemCreatedAt },
    }])
    expect(store.state.runs.get(`${workspaceId}|core-team|${resumed.run.runId}`)).toMatchObject({ workItemGeneration })

    // A take over starts a run of the same generation, so its commit names it the same way.
    const resumedRun = store.state.runs.get(`${workspaceId}|core-team|${resumed.run.runId}`)
    if (resumedRun === undefined) throw new Error('The resume stored no run.')
    const expired = new Date(Date.now() - 60_000).toISOString()
    store.state.runs.set(`${workspaceId}|core-team|${resumed.run.runId}`, {
      ...resumedRun, lastHeartbeatAt: expired, leaseExpiresAt: expired,
    })
    const takenOver = await runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', resumed.run.runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-3') },
      { requestId: 'take-over', idempotencyKey: 'take-over-generation' },
      { credentialId: 'agent-key', idempotencyKey: 'take-over-generation', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    expect(takenOver.supersededRun).toMatchObject({ runId: resumed.run.runId, outcome: 'superseded' })
    expect(workItemRowConditions(committed[1] ?? [], 'task-1')).toEqual([{
      ConditionExpression: 'revision = :expectedRevision AND createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
      ExpressionAttributeValues: { ':expectedRevision': 1, ':expectedCreatedAt': workItemCreatedAt },
    }])
    expect(store.state.runs.get(`${workspaceId}|core-team|${takenOver.run.runId}`)).toMatchObject({ workItemGeneration })
    expect(earlier.workItemGeneration).toEqual(workItemGeneration)
  })

  test('starts while the cost is under the limit, and reads no usage while the Team sets no limit', async () => {
    const { store, usage } = await configureSpentWorkItem(5_000_000)
    limitTeamCost(store, 5_000_001)
    expect((await start('under-limit')).run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(await costLimitedWorkItemIds()).toEqual([])

    store.state.claims.delete(`${workspaceId}|core-team|task-1`)
    limitTeamCost(store, undefined)
    /**
     * Fails the test if any usage is read.
     *
     * @returns Never; always rejects.
     */
    const failRead = async (): Promise<never> => {
      throw new Error('A Team without a limit must not read usage.')
    }
    usage.listMemberBuckets = failRead
    usage.readLateUsageSequence = failRead
    /**
     * Fails the test if any usage cost is read.
     *
     * @returns Never; always throws.
     */
    usage.readMemberCostPages = () => {
      throw new Error('A Team without a limit must not read usage.')
    }
    expect((await start('no-limit')).run).toMatchObject({ workItemId: 'task-1', state: 'active' })
  })

  test('counts the whole usage of a long run, past the bucket bound of the run list read', async () => {
    // The earlier run's first buckets, as many as the run list reads for one run, add up to less than the
    // limit; the bucket after them reaches it.
    const { store, usage, earlier } = await configureSpentWorkItem(1)
    await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'long-run', Array.from(
      { length: AGENT_RUN_USAGE_MAX_BUCKETS_PER_RUN },
      (_, index) => createUsageBucket(earlier, index === AGENT_RUN_USAGE_MAX_BUCKETS_PER_RUN - 1 ? 5_000_000 : 1, 20 + index * 10),
    ))
    const range = agentUsageRunBucketRange(earlier)
    const runListRead = await usage.listMemberBuckets(
      workspaceId, earlier.assigneeUserId, earlier.instanceIdHash, range.from, range.until, AGENT_RUN_USAGE_MAX_BUCKETS_PER_RUN,
    )
    expect(runListRead.hasMore).toBe(true)
    expect(runListRead.buckets.reduce((total, bucket) => total + bucket.costMicroUsd, 0)).toBe(AGENT_RUN_USAGE_MAX_BUCKETS_PER_RUN)

    limitTeamCost(store, 5_000_000)
    await expect(start('long-run')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('stops charging a run the agent never closed at its lease, so what the instance did next is not counted', async () => {
    const { store, usage } = await configureSpentWorkItem(0)
    // A run the agent walked away from 50 minutes ago, leaving it active: its 30 minute lease ran out 20
    // minutes ago, so the Work Item has not been this instance's to hold since then.
    const abandoned = seedActiveRun(store, 50)
    // The same member and instance spent on another Work Item afterwards. Usage rows name only the
    // member, the instance, and the time, so a range without an end would charge this to the Work Item
    // the instance left, and the mark would refuse its next run until a manager raised the limit.
    await usage.recordBatch(workspaceId, abandoned.assigneeUserId, 'elsewhere', [
      createUsageBucket({ ...abandoned, startedAt: new Date(Date.now() - 5 * 60_000).toISOString() }, 5_000_000, 0),
    ])
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store)).toBe('under')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    expect(await costLimitedWorkItemIds()).toEqual([])

    // A heartbeat of that run renews its lease, so the Work Item is the instance's again and the usage of
    // this moment counts for it: the bound follows the lease rather than cutting the run off for good.
    store.seed({ ...abandoned, lastHeartbeatAt: new Date().toISOString(), leaseExpiresAt: calculateLeaseExpiry(new Date(), 30) })
    expect(await checkCost(store)).toBe('newly-reached')
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('counts the usage of a run that started and finished inside one usage bucket', async () => {
    const { store, usage } = await configureSpentWorkItem(0)
    // A run of two seconds, started at a bucket's start, so its start and its finish share that bucket.
    const bucketMs = AGENT_USAGE_BUCKET_SECONDS * 1_000
    const startedAtMs = Math.floor((Date.now() - 50 * 60_000) / bucketMs) * bucketMs
    const brief = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-brief',
      }),
      credentialId: 'agent-key',
      startRevision: 3,
      leaseMinutes: 30,
      now: new Date(startedAtMs),
    }), 'paused', 'agent', new Date(startedAtMs + 2_000))
    store.seed(brief)
    // The run list reads an empty range for such a run, so only the range of the cost check counts it.
    const range = agentUsageRunBucketRange(brief)
    expect(range.until).toBe(range.from)
    await usage.recordBatch(workspaceId, brief.assigneeUserId, 'brief', [createUsageBucket(brief, 5_000_000, 0)])

    limitTeamCost(store, 5_000_000)
    await expect(start('brief-run')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('reads no more usage pages once the cost reached the limit', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { queries } = serveUsagePages([{ run: earlier, pageCosts: [2_500_000, 2_500_000, 1, 1] }])
    limitTeamCost(store, 5_000_000)
    await expect(start('reached-early')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(queries).toHaveLength(2)
  })

  /**
   * Reads the Work Item's AI cost limit as a manager of its Project, which never fails for a cost that
   * is still being counted.
   *
   * @param projectOptions - Fake directory options, given the manager role on the Work Item's Project.
   * @returns The response body.
   */
  async function viewAsManager(projectOptions: ReturnType<typeof configureUnstartedAssignedWorkItem>['projectOptions']): Promise<unknown> {
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const response = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-cost-limit', {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    return await response.json()
  }

  test('shows a manager the cost past the limit, reading on from where the check stopped', async () => {
    const { store, earlier, projectOptions } = await configureSpentWorkItem(0)
    const { queries, servedKeys } = serveUsagePages([{ run: earlier, pageCosts: [5_000_000, 1_000_000] }])
    limitTeamCost(store, 3_000_000)
    await expect(start('past-limit')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(queries).toHaveLength(1)

    expect(await viewAsManager(projectOptions)).toMatchObject({
      limited: true,
      amounts: { effectiveLimitMicroUsd: 3_000_000, spentMicroUsd: 6_000_000, spentIsLowerBound: false },
    })
    // The check saved how far it read, so the view reads on after the last row the check read, and
    // reads no row again.
    expect(queries).toHaveLength(2)
    expect(servedKeys).toHaveLength(2)
    expect(new Set(servedKeys).size).toBe(2)
  })

  test('shows a manager the whole cost of a Work Item whose finished runs reached the limit on their own (ADR 0149)', async () => {
    const { store, usage, projectOptions } = await configureSpentWorkItem(5_000_000)
    // The finished run reached the limit without the open run, which settles a check before its mark is
    // written. A view sets no limit, so no cost of it reaches one: every run is read and the amount shown
    // holds the open run's share as well.
    const open = seedActiveRun(store, 10)
    await usage.recordBatch(workspaceId, 'demo@example.com', 'open', [createUsageBucket(open, 2_000_000)])
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store)).toBe('newly-reached')

    expect(await viewAsManager(projectOptions)).toMatchObject({
      limited: true,
      amounts: { effectiveLimitMicroUsd: 5_000_000, spentMicroUsd: 7_000_000, spentIsLowerBound: false },
    })
  })

  test('shows a manager a lower bound while a start is told the cost is still being counted, and each view reads on until the cost is whole', async () => {
    const { store, earlier, projectOptions } = await configureSpentWorkItem(0)
    limitTeamCost(store, 50_000_000)
    // A start and the first view each read one page budget, each on after the last row the one before
    // read; the second view reads the last page.
    const budget = WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 1
    const { servedKeys } = serveUsagePages([{ run: earlier, pageCosts: Array.from({ length: 2 * budget + 1 }, () => 1_000_000) }])
    await expect(start('still-counting')).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })

    expect(await viewAsManager(projectOptions)).toMatchObject({
      limited: false,
      amounts: { effectiveLimitMicroUsd: 50_000_000, spentMicroUsd: 2 * budget * 1_000_000, spentIsLowerBound: true },
    })
    expect(await viewAsManager(projectOptions)).toMatchObject({
      limited: false,
      amounts: { spentMicroUsd: (2 * budget + 1) * 1_000_000, spentIsLowerBound: false },
    })
    // Each later read starts after the last row the one before read, so no row is read twice.
    expect(servedKeys).toHaveLength(2 * budget + 1)
    expect(new Set(servedKeys).size).toBe(2 * budget + 1)
    // Viewing places no mark, so nobody is told.
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('tells a manager the cost shown is a lower bound past the run cap', async () => {
    const { store, earlier, projectOptions } = await configureSpentWorkItem(0)
    limitTeamCost(store, 50_000_000)
    serveUsagePages([{ run: earlier, pageCosts: [1] }])
    // Each page of the run history names more runs, so the run cap stops the listing.
    store.listWorkItemRuns = async (_directoryId, _teamId, _workItemId, _cursor, limit) => ({
      runs: Array.from({ length: limit }, () => earlier), nextCursor: 'more',
    })
    expect(await viewAsManager(projectOptions)).toMatchObject({
      amounts: { spentMicroUsd: WORK_ITEM_AGENT_COST_MAX_RUNS, spentIsLowerBound: true },
    })
  })

  test('answers a start whose usage read ran out of pages under the limit as retryable, and reads on from there on retry', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const later = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-3',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: new Date(Date.now() - 30 * 60_000),
    }), 'paused', 'agent', new Date(Date.now() - 10 * 60_000))
    store.seed(later)
    // The budget is shared, and either run alone needs all of it past its first page, so the first
    // check reaches neither page that puts the Work Item over the limit.
    const pageCosts = [...Array.from({ length: WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES }, () => 1), 5_000_000]
    const { queries, servedKeys } = serveUsagePages([{ run: earlier, pageCosts }, { run: later, pageCosts }])
    limitTeamCost(store, 5_000_000)
    const counting = await start('page-budget').catch((error: unknown) => error)
    expect(counting).toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(counting instanceof Error ? counting.message : '').not.toMatch(/\d/)
    expect(queries).toHaveLength(2 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES)
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // The retry reads each run on after the last row the first check read of it, inside that row's
    // bucket, so it reads no row of either run again.
    const checkpoints = (await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs ?? []
    expect(checkpoints.map((checkpoint) => checkpoint.runId).sort()).toEqual([earlier.runId, later.runId].sort())
    await expect(start('page-budget-retry')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    const resumeKeys = checkpoints.map((checkpoint) => checkpoint.recordKey)
    const resumed = queries.slice(2 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES)
      .filter((query) => resumeKeys.includes(queryStartKey(query)))
    expect(resumed.map((query) => queryFrom(query)).sort()).toEqual(checkpoints.map((checkpoint) => checkpoint.bucketStart).sort())
    expect(servedKeys).toHaveLength(new Set(servedKeys).size)
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('starts once a read the page budget stopped is read on to its end under the limit, and later reads no page of that finished run', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const pages = WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 10
    const { queries, servedKeys } = serveUsagePages([{ run: earlier, pageCosts: Array.from({ length: pages }, () => 100_000) }])
    limitTeamCost(store, 5_000_000)
    await expect(start('counting')).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(queries).toHaveLength(1 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES)

    // The retry reads on after the last row the first check read, so no row is read twice.
    expect((await start('counted')).run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(queries).toHaveLength(pages)
    expect(servedKeys).toHaveLength(pages)
    expect(new Set(servedKeys).size).toBe(pages)

    // The read reached the end of the earlier run's settled range, so its checkpoint stands at that
    // range's own end, with the whole cost of the run and no sort key of a bucket to read on inside.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual([readToEndCheckpoint(earlier, pages * 100_000)])

    // A later check reads no page of that run, not even the last row, which ended no page, and only the
    // new run's first page.
    expect(await checkCost(store)).toBe('under')
    expect(queries).toHaveLength(pages + 1)
    expect(servedKeys).toHaveLength(pages)
  })

  test('keeps the progress of a concurrent check that saved first, and counts no page twice', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    serveUsagePages([{ run: earlier, pageCosts: Array.from({ length: WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 10 }, () => 100_000) }])
    limitTeamCost(store, 5_000_000)
    /**
     * Checks the Work Item's AI cost after a report.
     *
     * @returns How the cost compares with the limit.
     */
    const check = () => checkCost(store)
    const save = store.saveWorkItemCostReadProgress.bind(store)
    const saves: WorkItemAgentCostWriteResult[] = []
    let concurrent: Promise<unknown> | undefined
    /**
     * Lets a second check that read the same progress run and save before the first check saves.
     *
     * @param args - The save's arguments.
     * @returns How the save landed.
     */
    store.saveWorkItemCostReadProgress = async (...args: Parameters<typeof save>) => {
      if (concurrent === undefined) {
        concurrent = check()
        expect(await concurrent).toBe('counting')
      }
      const saved = await save(...args)
      saves.push(saved)
      return saved
    }
    expect(await check()).toBe('counting')
    expect(saves).toEqual(['written', 'rejected'])
    // Thirty pages of $0.10 stay under $5 only if the pages both checks read are counted once.
    expect(await check()).toBe('under')
  })

  test('keeps no checkpoint at usage newer than the margin, so usage that arrives below rows another instance stamped ahead is counted', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const active = seedActiveRun(store, 20)
    const { queries, addRow } = serveUsagePages([{ run: active, pageCosts: [100_000, 100_000] }])
    // Another instance of the same member, its clock 4 minutes ahead, wrote the newest rows, so the
    // second-to-last page ends at a row stamped in the future.
    const ahead = { ...active, instanceIdHash: hashAgentInstanceId('desktop-1'), startedAt: new Date(Date.now() + 4 * 60_000).toISOString() }
    addRow(createUsageBucket(ahead, 100_000, 0))
    addRow(createUsageBucket(ahead, 100_000, 10))
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store)).toBe('under')
    // The checkpoint stays at the run's last row, whose cost it counts, and not at the row stamped ahead
    // that ended the next page. The finished run, which has no row of its own, was read to the end of
    // its settled range.
    const settledBucket = createUsageBucket(active, 0, 30).bucketStart
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs).toEqual([{
      runId: active.runId, bucketStart: settledBucket, recordKey: usageRowKey(active, 30), costMicroUsd: 200_000, lateUsageSequence: 0,
    }, readToEndCheckpoint(earlier, 0)])

    // The run's own usage of this moment arrives after the check, below the rows stamped ahead.
    const before = queries.length
    addRow(createUsageBucket({ ...active, startedAt: new Date().toISOString() }, 5_000_000, 0))
    expect(await checkCost(store)).toBe('newly-reached')
    expect(queries.slice(before).map((query) => queryFrom(query))).toContain(settledBucket)
  })

  test('counts and adds usage in the member\'s own partition when another member holds a row of the same key', async () => {
    const { store } = await configureSpentWorkItem(0)
    const active = seedActiveRun(store, 20)
    const { addRow, usage } = serveUsagePages([{ run: active, pageCosts: [100_000] }])
    // A sort key holds the bucket, the instance and the model, none of which names the member, so
    // another member's row of the same instance ID and bucket carries the key of this run's row. Only
    // the partition tells the two apart.
    const sharedBucket = createUsageBucket(active, 5_000_000, 20)
    expect(addRow(sharedBucket, 'sato@example.com')).toBe(usageRowKey(active, 20))
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store)).toBe('under')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // An export of this member's usage adds to this member's row, and leaves the row of the same key
    // next door as it was.
    expect(await usage.recordBatch(workspaceId, active.assigneeUserId, 'batch-1', [createUsageBucket(active, 900_000, 20)], new Date()))
      .toBe('recorded')
    const own = await usage.listMemberBuckets(workspaceId, active.assigneeUserId, active.instanceIdHash, sharedBucket.bucketStart, undefined, 10)
    expect(own.buckets.map((bucket) => bucket.costMicroUsd)).toEqual([1_000_000])
    const neighbour = await usage.listMemberBuckets(workspaceId, 'sato@example.com', active.instanceIdHash, sharedBucket.bucketStart, undefined, 10)
    expect(neighbour.buckets.map((bucket) => bucket.costMicroUsd)).toEqual([5_000_000])
  })

  test('reads a run again from its start once it closed before its checkpoint, and drops checkpoints of runs it no longer lists', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const active = seedActiveRun(store, 20)
    const { queries } = serveUsagePages([{ run: active, pageCosts: [10_000, 1_000_000, 1_000_000, 1_000_000] }])
    await store.saveWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1', workItemGeneration, [{
      runId: 'run-no-longer-listed', bucketStart: createUsageBucket(active, 0, 20).bucketStart, costMicroUsd: 1, lateUsageSequence: 0,
    }], 0, new Date())
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store)).toBe('under')
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs).toEqual([{
      runId: active.runId, bucketStart: createUsageBucket(active, 0, 40).bucketStart, recordKey: usageRowKey(active, 40),
      costMicroUsd: 2_010_000, lateUsageSequence: 0,
    }, readToEndCheckpoint(earlier, 0)])

    // The run closes in the bucket of its second row, before its checkpoint, so only its first row is
    // left in its range. Under the lowered limit, any cost from the checkpoint would reach it.
    store.seed(finishAgentRun(active, 'paused', 'agent', new Date(Date.parse(active.startedAt) + 30_000)))
    limitTeamCost(store, 1_000_000)
    const before = queries.length
    expect(await checkCost(store)).toBe('under')
    // One query for the closed run, from the start of its range; the earlier run was read to its end.
    expect(queries.slice(before).map((query) => queryFrom(query)))
      .toEqual([agentUsageRunBucketRange(active).from])
  })

  test('counts usage stored late into a run whose whole range was read at the next check', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { queries, usage } = serveUsagePages([{ run: earlier, pageCosts: [1_000_000, 1_000_000, 1_000_000, 1_000_000] }])
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store)).toBe('under')
    // The run took several pages and was read to the end of its settled range, so the check saved a
    // checkpoint that holds every row of the run.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual([readToEndCheckpoint(earlier, 4_000_000)])

    // An export of the run's first bucket arrives hours late, which the receiver accepts for 7 days.
    expect(await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'late-export', [createUsageBucket(earlier, 1_000_000, 20)], new Date()))
      .toBe('recorded')
    const before = queries.length
    expect(await checkCost(store)).toBe('newly-reached')
    // The checkpoint was taken under the old sequence, so it no longer holds every row of the run and
    // the run is read from its start; trusted instead, its cost would stay under the limit.
    expect(queryFrom(queries[before] ?? {})).toBe(agentUsageRunBucketRange(earlier).from)
    expect(queryStartKey(queries[before] ?? {})).toBeUndefined()
    // The checkpoint is taken again at the range's end, now with the late usage, and saved under the new
    // sequence; kept under the old one, every later check would drop it and read the run from its start.
    expect(await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')).toEqual({
      revision: 2, workItemGeneration, runs: [readToEndCheckpoint(earlier, 5_000_000, 1)],
    })
  })

  test('reads a finished run again once its range no longer ends where its checkpoint stands', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { queries } = serveUsagePages([{ run: earlier, pageCosts: [1_000_000, 1_000_000] }])
    limitTeamCost(store, 3_000_000)
    expect(await checkCost(store)).toBe('under')
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual([readToEndCheckpoint(earlier, 2_000_000)])

    // The run is stored again with an earlier finish, as a repair of its end would, so its range now
    // ends in the bucket of its second row and the checkpoint stands past that end.
    const shortened = { ...earlier, finishedAt: new Date(Date.parse(earlier.startedAt) + 30_000).toISOString() }
    store.seed(shortened)
    const range = workItemAgentCostRunBucketRange(shortened)
    expect(range.until).toBe(createUsageBucket(earlier, 0, 30).bucketStart)
    const before = queries.length
    expect(await checkCost(store)).toBe('under')
    // The run is read from the start of its range again, and only the row the new range holds counts.
    expect(queryFrom(queries[before] ?? {})).toBe(range.from)
    expect(queryStartKey(queries[before] ?? {})).toBeUndefined()
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual([readToEndCheckpoint(shortened, 1_000_000)])
  })

  test('saves no checkpoint for a run whose range ends after the margin bound, so usage that arrives into it is counted', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    // A run of five minutes that has just finished: its range ends after the bound, so every bucket of
    // it may still receive usage without the receiver calling that usage late.
    const finished = finishAgentRun(seedActiveRun(store, 5), 'completed', 'agent', new Date())
    store.seed(finished)
    const { queries, usage } = serveUsagePages([{ run: finished, pageCosts: [100_000] }])
    limitTeamCost(store, 1_000_000)
    expect(await checkCost(store)).toBe('under')
    // The check read that run to the end of its range, but only the earlier run, which finished an hour
    // ago, has a settled range and left a checkpoint.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual([readToEndCheckpoint(earlier, 0)])

    // An export lands in a bucket of the finished run's range right after the check, soon enough that
    // the receiver stores it without raising the member's late usage sequence.
    expect(await usage.recordBatch(workspaceId, finished.assigneeUserId, 'export', [createUsageBucket(finished, 2_000_000, 60)], new Date()))
      .toBe('recorded')
    expect(await usage.readLateUsageSequence(workspaceId, finished.assigneeUserId)).toBe(0)

    const before = queries.length
    // Nothing holds the run's cost, so it is read from the start of its range again and the new row
    // counts; a checkpoint over its whole range would have hidden that row behind it and kept the
    // Work Item under the limit.
    expect(await checkCost(store)).toBe('newly-reached')
    expect(queryFrom(queries[before] ?? {})).toBe(workItemAgentCostRunBucketRange(finished).from)
    expect(queryStartKey(queries[before] ?? {})).toBeUndefined()
  })

  test('keeps the sequence read before the pages when usage is stored late while the check reads them', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { usage, onNextPage } = serveUsagePages([{ run: earlier, pageCosts: [1_000_000, 1_000_000, 1_000_000, 1_000_000] }])
    limitTeamCost(store, 5_000_000)
    // An export lands in the run's first bucket right after the check took that bucket's page and before it
    // reads the next one, so the check never counts it.
    onNextPage(async () => {
      expect(await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'racing-export', [createUsageBucket(earlier, 1_000_000, 20)], new Date()))
        .toBe('recorded')
    })
    expect(await checkCost(store)).toBe('under')
    // The checkpoint carries the sequence read before the pages, so the late write is not hidden behind it.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toMatchObject([{ costMicroUsd: 4_000_000, lateUsageSequence: 0 }])
    expect(await checkCost(store)).toBe('newly-reached')
  })

  test('drops a checkpoint at the next check when usage is stored late while the check that saves it reads', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { usage } = serveUsagePages([{ run: earlier, pageCosts: [1_000_000, 1_000_000, 1_000_000, 1_000_000] }])
    limitTeamCost(store, 5_000_000)
    const save = store.saveWorkItemCostReadProgress.bind(store)
    /**
     * Stores late usage into the run's first bucket after the check read its pages, then saves.
     *
     * @param args - The save's arguments.
     * @returns Whether the save landed.
     */
    store.saveWorkItemCostReadProgress = async (...args: Parameters<typeof save>) => {
      await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'racing-export', [createUsageBucket(earlier, 1_000_000, 20)], new Date())
      return await save(...args)
    }
    expect(await checkCost(store)).toBe('under')
    // The checkpoint carries the sequence read before the pages, so the late write is not hidden behind it.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toMatchObject([{ costMicroUsd: 4_000_000, lateUsageSequence: 0 }])
    store.saveWorkItemCostReadProgress = save
    expect(await checkCost(store)).toBe('newly-reached')
  })

  /**
   * Seeds a run of the caller's first instance that started and finished the given minutes ago.
   *
   * @param store - Store that holds the runs.
   * @param workItemId - Work Item of the run.
   * @param startedMinutesAgo - Minutes since the run started.
   * @param finishedMinutesAgo - Minutes since the run finished; undefined leaves it active.
   * @returns The run as listed while it was active, and the run as stored.
   */
  function seedRunOfFirstInstance(
    store: InMemoryAgentRunStore,
    workItemId: string,
    startedMinutesAgo: number,
    finishedMinutesAgo: number | undefined,
  ): { active: StoredAgentRun; stored: StoredAgentRun } {
    const active = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId,
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 3,
      leaseMinutes: 30,
      now: new Date(Date.now() - startedMinutesAgo * 60_000),
    })
    const stored = finishedMinutesAgo === undefined
      ? active
      : finishAgentRun(active, 'paused', 'agent', new Date(Date.now() - finishedMinutesAgo * 60_000))
    store.seed(stored)
    return { active, stored }
  }

  /**
   * Makes the store list task-1's runs as the given earlier views, one view a listing, before it
   * lists them as they are, as a listing read before the runs ended would.
   *
   * @param store - Store that holds the runs.
   * @param views - Runs each listing returns, in order.
   */
  function listStaleRuns(store: InMemoryAgentRunStore, views: StoredAgentRun[][]): void {
    const listCurrent = store.listWorkItemRuns.bind(store)
    store.listWorkItemRuns = async (directoryId, teamId, workItemId, cursor, limit) => {
      const view = workItemId === 'task-1' ? views.shift() : undefined
      return view === undefined
        ? await listCurrent(directoryId, teamId, workItemId, cursor, limit)
        : { runs: view.toSorted((left, right) => right.startedAt.localeCompare(left.startedAt)) }
    }
  }

  test('places no mark from a run read as active that ended before the same instance\'s next run on another Work Item spent', async () => {
    const { store, usage, earlier } = await configureSpentWorkItem(0)
    const ended = seedRunOfFirstInstance(store, 'task-1', 50, 45)
    const next = seedRunOfFirstInstance(store, 'task-2', 40, undefined)
    store.state.claims.delete(`${workspaceId}|core-team|task-2`)
    await usage.recordBatch(workspaceId, 'demo@example.com', 'race', [
      createUsageBucket(ended.stored, 1_000_000),
      // Inside the range the ended run had while it was read as active.
      createUsageBucket(next.stored, 5_000_000, 600),
    ])
    limitTeamCost(store, 5_000_000)
    // The check lists the run while it is active and reads the next run's usage in its open range; the
    // runs listed again show it ended, so the cost is added up again from its real range.
    listStaleRuns(store, [[earlier, ended.active]])
    expect(await checkCost(store)).toBe('under')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    // A start that read the same stale listing is not refused for the other Work Item's usage.
    listStaleRuns(store, [[earlier, ended.active]])
    expect((await start('after-stale-listing')).run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(await costLimitedWorkItemIds()).toEqual([])
  })

  test('answers as still counting when the ranges read change again while the cost is confirmed', async () => {
    const { store, usage, earlier } = await configureSpentWorkItem(0)
    const first = seedRunOfFirstInstance(store, 'task-1', 50, 45)
    const second = seedRunOfFirstInstance(store, 'task-1', 44, 41)
    const next = seedRunOfFirstInstance(store, 'task-2', 40, undefined)
    store.state.claims.delete(`${workspaceId}|core-team|task-2`)
    await usage.recordBatch(workspaceId, 'demo@example.com', 'race', [createUsageBucket(next.stored, 5_000_000, 600)])
    limitTeamCost(store, 5_000_000)
    // Each listing shows one more of the two runs ended, so neither reading can be trusted.
    listStaleRuns(store, [[earlier, first.active, second.active], [earlier, first.stored, second.active]])
    expect(await checkCost(store)).toBe('counting')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    listStaleRuns(store, [[earlier, first.active, second.active], [earlier, first.stored, second.active]])
    await expect(start('ranges-keep-changing')).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    // Read as they are, the runs hold none of the other Work Item's usage.
    expect(await checkCost(store)).toBe('under')
  })

  test('places no mark when a run counted as open closes before its lease while the mark is written (ADR 0149)', async () => {
    const { store, usage } = await configureSpentWorkItem(0)
    // The run is still open while the cost is added up and while the runs are listed again to confirm
    // it, so its range ends at the lease it holds, 20 minutes ago.
    const open = seedRunOfFirstInstance(store, 'task-1', 50, undefined)
    const next = seedRunOfFirstInstance(store, 'task-2', 40, undefined)
    store.state.claims.delete(`${workspaceId}|core-team|task-2`)
    // The limit is only reached by the usage the same instance spent on the other Work Item, inside the
    // open range but after the finish the agent is about to record.
    await usage.recordBatch(workspaceId, 'demo@example.com', 'race', [createUsageBucket(next.stored, 5_000_000, 600)])
    limitTeamCost(store, 5_000_000)
    const mark = store.markWorkItemCostLimitReached.bind(store)
    /**
     * Closes the run before its lease, as the agent does between the confirmation listing and the mark.
     *
     * @param args - The mark's arguments, the runs it fences included.
     * @returns How the mark ended.
     */
    store.markWorkItemCostLimitReached = async (...args: Parameters<typeof mark>) => {
      store.seed(finishAgentRun(open.active, 'paused', 'agent', new Date(Date.now() - 45 * 60_000)))
      return await mark(...args)
    }

    // The mark is committed with a condition check on the run it was counted over, so the finish keeps it
    // out and the cost is not settled: it is counted again rather than refusing the Work Item for usage
    // that the narrower range does not hold.
    expect(await checkCost(store)).toBe('counting')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    store.markWorkItemCostLimitReached = mark
    // Read as it is now, the run's range holds none of the other Work Item's usage, so the next check
    // finds the cost under the limit and a start is let through.
    expect(await checkCost(store)).toBe('under')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    store.state.claims.delete(`${workspaceId}|core-team|task-1`)
    expect((await start('after-close-before-lease')).run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(await costLimitedWorkItemIds()).toEqual([])
  })

  test('tells nobody when a run counted as open closes before its lease while the mark is written (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store, usage } = await configureSpentWorkItem(0)
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      // The limit is reached by the open run's own usage alone, so the cost stands on the range its lease
      // gives it and the mark fences the run; the finished run spent nothing.
      const open = seedRunOfFirstInstance(store, 'task-1', 50, undefined)
      await usage.recordBatch(workspaceId, 'demo@example.com', 'open', [createUsageBucket(open.active, 5_000_000)])
      const mark = store.markWorkItemCostLimitReached.bind(store)
      /**
       * Closes the run before its lease, as the agent does between the confirmation listing and the mark.
       *
       * @param args - The mark's arguments, the runs it fences included.
       * @returns How the mark ended.
       */
      store.markWorkItemCostLimitReached = async (...args: Parameters<typeof mark>) => {
        store.seed(finishAgentRun(open.active, 'paused', 'agent', new Date(Date.now() - 45 * 60_000)))
        return await mark(...args)
      }

      // The announcement is one item of the transaction the run's check cancelled, so the assignee and
      // the managers are not told of a limit the next check may no longer find.
      expect(await checkCost(store)).toBe('counting')
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      expect(announcements).toEqual([])

      // The run's own usage lies inside the narrower range it holds now, so the cost still reaches the
      // limit, every range has settled, and the next check marks the Work Item and tells them once.
      store.markWorkItemCostLimitReached = mark
      expect(await checkCost(store)).toBe('newly-reached')
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ eventType: 'agent-run.cost-limit-reached', metadata: { issueId: 'task-1' } })
    })
  })

  test('answers as still counting when the mark of a cost counted over an open range is never confirmed (ADR 0149)', async () => {
    const { store, usage } = await configureSpentWorkItem(0)
    // The run stays open through the count and the confirmation listing, so the cost is added up over the
    // range its lease gives it, which only a mark the run's own condition check lets through confirms.
    seedRunOfFirstInstance(store, 'task-1', 50, undefined)
    const next = seedRunOfFirstInstance(store, 'task-2', 40, undefined)
    store.state.claims.delete(`${workspaceId}|core-team|task-2`)
    // The limit is only reached by the usage the same instance spent on the other Work Item, inside the
    // open range but after the finish the agent could record at any moment.
    await usage.recordBatch(workspaceId, 'demo@example.com', 'race', [createUsageBucket(next.stored, 5_000_000, 600)])
    limitTeamCost(store, 5_000_000)
    const mark = store.markWorkItemCostLimitReached.bind(store)
    let marks = 0
    /**
     * Fails like throttled storage, so the check never learns whether the run it fenced is still active.
     *
     * @returns Never; always rejects.
     */
    store.markWorkItemCostLimitReached = async () => {
      marks += 1
      throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
    }
    // A write that failed may be one the fence cancelled, so the cost is not settled: it is counted again
    // rather than refusing the Work Item for usage a narrower range would not hold.
    expect(await checkCost(store)).toBe('counting')
    expect(marks).toBe(1)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    const settings = await store.getSettings(workspaceId, 'core-team')
    const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
    await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
    ))).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })

    /**
     * Never answers, like a conditional update the table left in flight, which the fence may yet cancel.
     *
     * @returns Never; the promise stays pending.
     */
    store.markWorkItemCostLimitReached = async () => {
      marks += 1
      return await new Promise<never>(() => undefined)
    }
    await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
    ))).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(marks).toBe(3)

    // A write that answers settles it: the run still holds the range the cost was added up over, so the
    // mark is placed and the start is refused as over the limit.
    store.markWorkItemCostLimitReached = mark
    expect(await checkCost(store)).toBe('newly-reached')
    await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', subject, settings, new Date(),
    ))).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
  })

  test('tells nobody and counts again when the transaction of a mark over an open range fails (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store, usage } = await configureSpentWorkItem(0)
      // The run stays open through the count and the confirmation listing, so the cost is added up over
      // the range its lease gives it, which only the run's own condition check in the mark confirms.
      seedRunOfFirstInstance(store, 'task-1', 50, undefined)
      const next = seedRunOfFirstInstance(store, 'task-2', 40, undefined)
      store.state.claims.delete(`${workspaceId}|core-team|task-2`)
      // The limit is only reached by the usage the same instance spent on the other Work Item, inside the
      // open range but after the finish the agent could record at any moment.
      await usage.recordBatch(workspaceId, 'demo@example.com', 'race', [createUsageBucket(next.stored, 5_000_000, 600)])
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      const announcing = store.markWorkItemCostLimitReached.bind(store)
      let announced = 0
      /**
       * Fails the whole transaction like throttled storage, counting the events it would have committed.
       *
       * @param args - The mark's arguments, the events that announce it included.
       * @returns Never; always rejects.
       */
      store.markWorkItemCostLimitReached = async (...args: Parameters<typeof announcing>) => {
        announced += (args[9] ?? []).length
        throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
      }

      // The transaction carried the announcement and committed none of its items, so nobody was told, and
      // a transaction that failed may be one the run's check cancelled: the cost is counted again rather
      // than refusing the Work Item for usage a narrower range would not hold.
      expect(await checkCost(store)).toBe('counting')
      expect(announced).toBe(1)
      expect(announcements).toEqual([])
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      const settings = await store.getSettings(workspaceId, 'core-team')
      const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
      await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
        workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
      ))).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })

      // A transaction that commits settles it: the run still holds the range the cost was added up over,
      // so the mark is placed, the assignee and the managers are told once, and the start is refused.
      store.markWorkItemCostLimitReached = announcing
      expect(await checkCost(store)).toBe('newly-reached')
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ eventType: 'agent-run.cost-limit-reached', metadata: { issueId: 'task-1' } })
      await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
        workspaceId, 'core-team', subject, settings, new Date(),
      ))).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    })
  })

  test('refuses a start over a cost the finished runs reached the limit with, whatever the mark write finds (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000)
      // The Work Item's open run spent nothing inside the range its lease gives it, so the finished run's
      // cost reaches the limit on its own and no range the cost stands on can still move.
      const open = seedActiveRun(store, 10)
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      const announcing = store.markWorkItemCostLimitReached.bind(store)
      let announced = 0
      /** Runs each mark write fenced as still active, in the order the marks were written. */
      const fenced: (readonly string[])[] = []
      /**
       * Fails the whole transaction like throttled storage, counting the events and the run fences it
       * would have committed.
       *
       * @param args - The mark's arguments, the events that announce it and the runs it fences included.
       * @returns Never; always rejects.
       */
      store.markWorkItemCostLimitReached = async (...args: Parameters<typeof announcing>) => {
        announced += (args[9] ?? []).length
        fenced.push(args[10] ?? [])
        throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
      }
      // The cost was settled before the write, so a mark that failed leaves the refusal standing rather
      // than counting again: a start is refused as over the limit, not as still counting. The transaction
      // carried the announcement and committed none of its items, so nobody was told of it yet.
      expect(await checkCost(store)).toBe('reached')
      expect(announced).toBe(1)
      expect(fenced).toEqual([[]])
      expect(announcements).toEqual([])
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      const settings = await store.getSettings(workspaceId, 'core-team')
      const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
      await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
        workspaceId, 'core-team', subject, settings, new Date(),
      ))).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })

      /**
       * Closes the open run before its lease, as the agent may between the count and the mark, and then
       * writes the mark as the store would.
       *
       * @param args - The mark's arguments, the runs it fences included.
       * @returns How the mark ended.
       */
      store.markWorkItemCostLimitReached = async (...args: Parameters<typeof announcing>) => {
        fenced.push(args[10] ?? [])
        store.seed(finishAgentRun(open, 'paused', 'agent', new Date(Date.now() - 5 * 60_000)))
        return await announcing(...args)
      }
      // The cost stands on no open range, so the mark fences no run and the finish cannot cancel it: the
      // mark is placed and the assignee and the managers are told once.
      expect(await checkCost(store)).toBe('newly-reached')
      expect(fenced[fenced.length - 1]).toEqual([])
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ eventType: 'agent-run.cost-limit-reached', metadata: { issueId: 'task-1' } })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration })
      expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
    })
  })

  test('refuses a start over a cost the finished runs reached the limit with only together, past an open run of its own (ADR 0149)', async () => {
    const { store, usage, earlier } = await configureSpentWorkItem(0)
    // A second finished run, and the Work Item's open run, which spent inside the range its lease gives
    // it. Every cost was saved by earlier checks, under a limit that was lowered since, so the open run's
    // share alone takes the total to the limit and the two finished runs reach it only between them.
    const { stored: between } = seedRunOfFirstInstance(store, 'task-1', 50, 45)
    const open = seedActiveRun(store, 10)
    const lateUsageSequence = await usage.readLateUsageSequence(workspaceId, earlier.assigneeUserId)
    await store.saveWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1', workItemGeneration, [
      { runId: open.runId, bucketStart: createUsageBucket(open, 0, 20).bucketStart, costMicroUsd: 1_000_000, lateUsageSequence },
      readToEndCheckpoint(between, 4_000_000, lateUsageSequence),
      readToEndCheckpoint(earlier, 1_000_000, lateUsageSequence),
    ], 0, new Date())
    limitTeamCost(store, 5_000_000)
    const mark = store.markWorkItemCostLimitReached.bind(store)
    let marks = 0
    /**
     * Fails like throttled storage, so the check never learns whether its mark landed.
     *
     * @returns Never; always rejects.
     */
    store.markWorkItemCostLimitReached = async () => {
      marks += 1
      throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
    }
    // The oldest run is counted after the total reached the limit, so only its saved cost is added; left
    // out, the finished runs would read as under the limit and the failed mark would leave the Work Item
    // still counting. Their rows are final, so the cost is settled before the write and the refusal stands.
    expect(await checkCost(store)).toBe('reached')
    expect(marks).toBe(1)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    const settings = await store.getSettings(workspaceId, 'core-team')
    const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
    await expect(runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', subject, settings, new Date(),
    ))).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(marks).toBe(2)

    // A write that answers places the mark, which fences no run since the cost stands on no open range.
    store.markWorkItemCostLimitReached = mark
    expect(await checkCost(store)).toBe('newly-reached')
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
      .toMatchObject({ reachedLimitMicroUsd: 5_000_000, workItemGeneration })
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('refuses a start without counting again when a renewed lease only widened the range of a run read as active (ADR 0149)', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    // The run's lease had run out five minutes before the check listed it; a heartbeat of the instance
    // renewed it since, so the confirmation listing shows the same run with a range that ends later.
    const { active } = seedRunOfFirstInstance(store, 'task-1', 35, undefined)
    store.seed({ ...active, leaseExpiresAt: new Date(Date.now() + 25 * 60_000).toISOString() })
    const { queries } = serveUsagePages([{ run: active, pageCosts: [5_000_000] }])
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    listStaleRuns(store, [[earlier, active]])
    const refusal = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(),
    )).catch((error: unknown) => error)
    expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    // One query a run and none after the confirmation listing: a range that only grew adds cost rather
    // than removing it, so the cost read under the shorter range already reached the limit.
    expect(queries).toHaveLength(2)
  })

  test('keeps the checkpoint of the oldest of the most runs a check reads, so its pages past the budget are read to their end', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    // Newer runs of the last hour, each with a checkpoint saved by an earlier check, so the progress row
    // holds a checkpoint for every run the check reads.
    const newer = Array.from({ length: WORK_ITEM_AGENT_COST_MAX_RUNS - 1 }, (_unused, index) => {
      const startedAt = new Date(Date.now() - 50 * 60_000 + index * 1_000)
      const run = finishAgentRun(createActiveAgentRun({
        directoryId: workspaceId,
        teamId: 'core-team',
        workItemId: 'task-1',
        workItemGeneration,
        assigneeUserId: 'demo@example.com',
        start: readStartAgentRunRequest({
          expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: `laptop-${index + 10}`,
        }),
        credentialId: 'agent-key',
        startRevision: 3 + index,
        leaseMinutes: 30,
        now: startedAt,
      }), 'paused', 'agent', new Date(startedAt.getTime() + 30_000))
      store.seed(run)
      return run
    })
    await store.saveWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1', workItemGeneration, newer.map((run) => ({
      runId: run.runId, bucketStart: agentUsageRunBucketRange(run).from, costMicroUsd: 0, lateUsageSequence: 0,
    })), 0, new Date())
    // The oldest run needs more pages past its first than two checks' budgets hold, and stays under the limit.
    const pages = 2 * WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 10
    serveUsagePages([{ run: earlier, pageCosts: Array.from({ length: pages }, () => 1_000) }])
    limitTeamCost(store, 5_000_000)

    expect(await checkCost(store)).toBe('counting')
    const progress = await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')
    expect(progress?.runs).toHaveLength(WORK_ITEM_AGENT_COST_MAX_RUNS)
    expect(progress?.runs.find((checkpoint) => checkpoint.runId === earlier.runId)).toEqual({
      runId: earlier.runId,
      bucketStart: createUsageBucket(earlier, 0, 20 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES * 10).bucketStart,
      recordKey: usageRowKey(earlier, 20 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES * 10),
      costMicroUsd: (WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 1) * 1_000,
      lateUsageSequence: 0,
    })
    expect(await checkCost(store)).toBe('counting')
    expect(await checkCost(store)).toBe('under')
  })

  /**
   * Serves a run whose second bucket holds more rows than one check reads, each row its own page.
   *
   * @param run - Run the usage belongs to.
   * @param wideBucketRows - Rows of the wide bucket; more than one check's pages by default.
   * @returns What {@link serveUsagePages} returns, and the sort keys of the wide bucket's rows in key order.
   */
  function serveBucketWiderThanOneCheck(run: StoredAgentRun, wideBucketRows = WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 5) {
    const served = serveUsagePages([{ run, pageCosts: [10_000] }])
    const spanning = Array.from({ length: wideBucketRows }, (_unused, index) =>
      served.addRow({ ...createUsageBucket(run, 100_000, 30), model: `model-${String(index).padStart(2, '0')}` }))
    served.addRow(createUsageBucket(run, 10_000, 40))
    return { ...served, spanning }
  }

  test('reads on inside a bucket that holds more rows than one check, so the Work Item reaches a verdict', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { queries, spanning } = serveBucketWiderThanOneCheck(earlier)
    expect(spanning).toHaveLength(WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 5)
    // The whole cost, 2,520,000, stays under the limit.
    limitTeamCost(store, 3_000_000)

    // The first check spends its budget inside the wide bucket and keeps the sort key it stopped at.
    expect(await checkCost(store)).toBe('counting')
    const progress = await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')
    expect(progress?.runs).toEqual([{
      runId: earlier.runId,
      bucketStart: createUsageBucket(earlier, 0, 30).bucketStart,
      recordKey: spanning[WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES - 1],
      costMicroUsd: 10_000 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES * 100_000,
      lateUsageSequence: 0,
    }])

    // The next check reads the rest of the bucket after that key and reaches a verdict. Counting the
    // bucket's first rows again would pass the limit instead.
    const before = queries.length
    expect(await checkCost(store)).toBe('under')
    expect(queryStartKey(queries[before] ?? {})).toBe(spanning[WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES - 1])
  })

  test('saves a checkpoint that moved on inside the same bucket, so a bucket wider than two checks still reaches a verdict', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    // The bucket needs a third check, so the second check only moves its checkpoint on within that bucket.
    const { spanning } = serveBucketWiderThanOneCheck(earlier, 2 * WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 5)
    // The whole cost, 4,520,000, stays under the limit.
    limitTeamCost(store, 5_000_000)

    expect(await checkCost(store)).toBe('counting')
    const first = (await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs
    expect(first).toEqual([{
      runId: earlier.runId,
      bucketStart: createUsageBucket(earlier, 0, 30).bucketStart,
      recordKey: spanning[WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES - 1],
      costMicroUsd: 10_000 + WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES * 100_000,
      lateUsageSequence: 0,
    }])

    // The second check stops inside the same bucket, on a newer row of it, and its progress is saved
    // even though the bucket and the late usage sequence are the ones already saved.
    expect(await checkCost(store)).toBe('counting')
    const second = (await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs
    expect(second).toEqual([{
      runId: earlier.runId,
      bucketStart: createUsageBucket(earlier, 0, 30).bucketStart,
      recordKey: spanning[2 * WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES],
      costMicroUsd: 10_000 + (2 * WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 1) * 100_000,
      lateUsageSequence: 0,
    }])
    expect(second?.[0]?.bucketStart).toBe(first?.[0]?.bucketStart ?? '')
    expect((second?.[0]?.recordKey ?? '') > (first?.[0]?.recordKey ?? '')).toBe(true)

    // Without that saved move the third check would read the second check's rows again and keep counting.
    expect(await checkCost(store)).toBe('under')
  })

  test('drops the checkpoint inside a wide bucket once usage is stored late into that bucket', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const { queries, usage } = serveBucketWiderThanOneCheck(earlier)
    limitTeamCost(store, 3_000_000)
    expect(await checkCost(store)).toBe('counting')

    // An export arrives hours late with a row of the wide bucket that sorts behind the checkpoint's key.
    expect(await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'late-export', [
      { ...createUsageBucket(earlier, 100_000, 30), model: 'model-00-late' },
    ], new Date())).toBe('recorded')
    const before = queries.length
    expect(await checkCost(store)).toBe('counting')
    // The checkpoint no longer holds every row up to its key, so the run is read from its start.
    expect(queryFrom(queries[before] ?? {})).toBe(agentUsageRunBucketRange(earlier).from)
    expect(queryStartKey(queries[before] ?? {})).toBeUndefined()
  })

  test('keeps no sort key in a checkpoint at the bucket on the margin bound, and reads that bucket again', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    const active = seedActiveRun(store, 20)
    // Every row is placed by the bound of this check, so the served pages bring none of their own.
    const { queries, addRow } = serveUsagePages([])
    const now = new Date()
    const bound = workItemAgentCostCheckpointBound(now)
    const bucketMs = AGENT_USAGE_BUCKET_SECONDS * 1_000
    addRow(usageBucketAt(active, formatUsageBucketStart(Date.parse(bound) - bucketMs), 100_000))
    const boundKey = addRow(usageBucketAt(active, bound, 100_000))
    addRow(usageBucketAt(active, formatUsageBucketStart(Date.parse(bound) + bucketMs), 100_000))
    limitTeamCost(store, 5_000_000)

    // The page that ends in the bound bucket leaves the checkpoint at that bucket's own start: a write
    // into it that this check could miss is not yet stored late, so no sort key of it may be passed.
    expect(await checkCost(store, now)).toBe('under')
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs).toEqual([{
      runId: active.runId, bucketStart: bound, costMicroUsd: 100_000, lateUsageSequence: 0,
    }, readToEndCheckpoint(earlier, 0)])

    // The next check reads that bucket again from its start, so a row stored into it in the meantime,
    // which raises no late usage sequence yet, is still counted.
    const before = queries.length
    expect(await checkCost(store, now)).toBe('under')
    expect(queries.slice(before).filter((query) => queryFrom(query) === bound).map((query) => queryStartKey(query)))
      .toEqual([undefined, boundKey])
  })

  test('leaves a checkpoint at its bucket start when a page ends on a sort key too long to keep', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    // An active run, whose lease has not run out, so its range is never read to its end and the
    // fallback stays visible.
    const active = seedActiveRun(store, 20)
    const { queries, addRow } = serveUsagePages([{ run: active, pageCosts: [1_000_000] }])
    // A long model name, such as an ARN, makes a sort key the progress row cannot keep.
    const longKey = addRow({ ...createUsageBucket(active, 1_000_000, 30), model: arnModel })
    expect(fitsWorkItemAgentCostCheckpointRecordKey(longKey)).toBe(false)
    addRow(createUsageBucket(active, 1_000_000, 40))
    limitTeamCost(store, 5_000_000)

    // The checkpoint falls back to the bucket's start, so the progress row keeps no key past its bound
    // and the next check can read it.
    expect(await checkCost(store)).toBe('under')
    const bucketStart = createUsageBucket(active, 0, 30).bucketStart
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs).toEqual([{
      runId: active.runId, bucketStart, costMicroUsd: 1_000_000, lateUsageSequence: 0,
    }, readToEndCheckpoint(earlier, 0)])

    // That bucket's rows are read again, and the cost the checkpoint carries covers only the buckets
    // before it, so the whole cost is counted once.
    const before = queries.length
    expect(await checkCost(store)).toBe('under')
    const resumed = queries.slice(before).filter((query) => queryFrom(query) === bucketStart)
    expect(resumed.map((query) => queryStartKey(query))).toEqual([undefined, longKey])
  })

  test('keeps a checkpoint inside a bucket when a later page of that bucket ends on a sort key too long to keep', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    // An active run, whose lease has not run out, so its range is never read to its end and the
    // checkpoint stays visible.
    const active = seedActiveRun(store, 20)
    const { queries, addRow } = serveUsagePages([{ run: active, pageCosts: [1_000_000] }])
    // One bucket holds two rows: the first fits a checkpoint, the second, an ARN model, does not.
    const keptKey = addRow({ ...createUsageBucket(active, 1_000_000, 30), model: bedrockModel })
    const longKey = addRow({ ...createUsageBucket(active, 1_000_000, 30), model: arnModel })
    expect(keptKey < longKey).toBe(true)
    addRow(createUsageBucket(active, 1_000_000, 40))
    limitTeamCost(store, 5_000_000)

    // The page that ends on the long key leaves the checkpoint where it was, inside the bucket: the
    // bucket's start would read the rows up to that key again, whose cost the checkpoint already carries.
    expect(await checkCost(store)).toBe('under')
    const bucketStart = createUsageBucket(active, 0, 30).bucketStart
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs).toEqual([{
      runId: active.runId, bucketStart, recordKey: keptKey, costMicroUsd: 2_000_000, lateUsageSequence: 0,
    }, readToEndCheckpoint(earlier, 0)])

    // Four rows of $1 stay under $5 only while the rows up to the checkpoint's key are read once.
    const before = queries.length
    expect(await checkCost(store)).toBe('under')
    expect(queryStartKey(queries[before] ?? {})).toBe(keptKey)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('keeps a check\'s result when its progress cannot be saved', async () => {
    const { store, earlier } = await configureSpentWorkItem(0)
    serveUsagePages([{ run: earlier, pageCosts: [100_000, 100_000, 5_000_000] }])
    limitTeamCost(store, 5_000_000)
    /**
     * Fails like a progress row DynamoDB refuses to store.
     *
     * @returns Never; always rejects.
     */
    store.saveWorkItemCostReadProgress = async () => {
      throw Object.assign(new Error('Item size has exceeded the maximum allowed size'), { name: 'ValidationException' })
    }
    await expect(start('progress-unsaved')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('lists no cost-limited Work Item while the marks cannot be read, and still refuses a start on a marked one', async () => {
    const { store } = await configureSpentWorkItem(5_000_000)
    limitTeamCost(store, 5_000_000)
    await expect(start('marked')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
    const listWorkItemCostLimits = store.listWorkItemCostLimits.bind(store)
    /**
     * Fails like throttled storage.
     *
     * @returns Never; always rejects.
     */
    store.listWorkItemCostLimits = async () => {
      throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
    }
    expect(await costLimitedWorkItemIds()).toEqual([])
    await expect(start('marked-while-unlisted')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
    // Any other failure, such as reading a marked Work Item's Project, only drops the early hint too,
    // so the context still reaches held runs and other Teams' work.
    /**
     * Fails with an error that is not an Agent Run storage failure.
     *
     * @returns Never; always rejects.
     */
    store.listWorkItemCostLimits = async () => {
      throw new Error('unexpected')
    }
    expect(await costLimitedWorkItemIds()).toEqual([])
    await expect(start('marked-while-broken')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
    store.listWorkItemCostLimits = listWorkItemCostLimits
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
  })

  test('gives up the cost-limited list past its deadline and cuts a long list, so the agent context still answers', async () => {
    const { store } = await configureSpentWorkItem(5_000_000)
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const hidden = 100
    for (let index = 0; index < WORK_ITEM_COST_LIMITED_LIST_MAX_IDS + hidden + 1; index += 1) {
      await store.markWorkItemCostLimitReached(
        workspaceId, 'core-team', `marked-${String(index).padStart(4, '0')}`, workItemGeneration, undefined, undefined, 5_000_000, new Date(),
      )
    }
    const checked: string[] = []
    /**
     * Hides the first marked Work Items from the caller, so the cut must follow the visibility check.
     *
     * @param workItemId - Marked Work Item.
     * @returns The Work Item as the caller sees it, or undefined while the caller may not view it.
     */
    const canView = async (workItemId: string) => {
      checked.push(workItemId)
      return workItemId >= `marked-${String(hidden).padStart(4, '0')}`
        ? { projectId: undefined, assigneeUserId: 'demo@example.com' }
        : undefined
    }
    const listed = await runWithTestAppDependencies(() =>
      listCostLimitedWorkItemIdsForAgents(workspaceId, 'core-team', settings, canView))
    expect(listed).toHaveLength(WORK_ITEM_COST_LIMITED_LIST_MAX_IDS)
    expect(listed[0]).toBe(`marked-${String(hidden).padStart(4, '0')}`)
    // The checks stop once the list is full, before the last marked Work Item is read.
    expect(checked).not.toContain(`marked-${String(WORK_ITEM_COST_LIMITED_LIST_MAX_IDS + hidden).padStart(4, '0')}`)

    // Checks that outlast the deadline give an empty list, and no new check starts after it.
    let started = 0
    /**
     * Answers each check after the deadline has passed.
     *
     * @returns The Work Item as the caller sees it, late.
     */
    const slow = async () => {
      started += 1
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { projectId: undefined, assigneeUserId: 'demo@example.com' }
    }
    expect(await runWithTestAppDependencies(() =>
      listCostLimitedWorkItemIdsForAgents(workspaceId, 'core-team', settings, slow, 20))).toEqual([])
    const startedAtDeadline = started
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(started).toBe(startedAtDeadline)
    expect(startedAtDeadline).toBeLessThan(WORK_ITEM_COST_LIMITED_LIST_MAX_IDS)
  })

  test('fits the cost-limited list into the room the rest of the agent context leaves, counting UTF-8 bytes', () => {
    const context: AgentContext = {
      schemaVersion: 1, teamId: 'core-team', revision: 1, acceptNewRuns: true, readyStatusIds: ['todo'],
      resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {},
      projectAllowedRuntimes: { refero: ['codex'] }, costLimitedWorkItemIds: [],
    }
    /**
     * Measures a response body as the MCP reads it.
     *
     * @param value - Response body.
     * @returns Its UTF-8 length in bytes.
     */
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
    const base = bytes(context)
    // Multibyte characters and escaped quotes count as the bytes they take in the body.
    const ids = ['課題-一', 'quote-"', '課題-二', 'last']
    const twoFit = base + bytes(ids[0]) + 1 + bytes(ids[1])
    const fitted = fitCostLimitedWorkItemIds(context, ids, twoFit)
    expect(fitted.costLimitedWorkItemIds).toEqual(['課題-一', 'quote-"'])
    expect(bytes(fitted)).toBe(twoFit)
    expect(fitCostLimitedWorkItemIds(context, ids, twoFit - 1).costLimitedWorkItemIds).toEqual(['課題-一'])
    // A context that only fits without the list keeps the rest of it whole.
    expect(fitCostLimitedWorkItemIds(context, ids, base)).toEqual(context)
    expect(fitCostLimitedWorkItemIds(context, ids).costLimitedWorkItemIds).toEqual(ids)
  })

  test('lifts the mark when a manager raises the Team limit above it, and keeps it when the limit is lowered', async () => {
    const { store } = await configureSpentWorkItem(5_000_000)
    limitTeamCost(store, 5_000_000)
    await expect(start('marked')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
    limitTeamCost(store, 4_000_000)
    expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
    await expect(start('lowered')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })

    limitTeamCost(store, 6_000_000)
    expect(await costLimitedWorkItemIds()).toEqual([])
    expect((await start('raised')).run).toMatchObject({ state: 'active' })
  })

  test('refuses a resume and a take over once the cost reached the limit', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store } = await configureSpentWorkItem(5_000_000, 'started')
    limitTeamCost(store, 5_000_000)
    await expect(runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'resume', idempotencyKey: 'resume' },
      { credentialId: 'agent-key', idempotencyKey: 'resume', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })

    // A stalled run that spent the limit itself cannot be taken over either.
    const { store: takeOverStore } = configureUnstartedAssignedWorkItem({ statusCategory: 'started' })
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    limitTeamCost(takeOverStore, 5_000_000, { allowTakeoverAfterLeaseExpiry: true })
    const stalled = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: new Date(Date.now() - 7_200_000),
    })
    takeOverStore.seed(stalled)
    await usage.recordBatch(workspaceId, stalled.assigneeUserId, 'stalled', [createUsageBucket(stalled, 5_000_000)])
    await expect(runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', stalled.runId,
      { runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-3') },
      { requestId: 'take-over', idempotencyKey: 'take-over' },
      { credentialId: 'agent-key', idempotencyKey: 'take-over', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(takeOverStore.state.claims.get(`${workspaceId}|core-team|task-1`)).toMatchObject({ runId: stalled.runId })
  })

  test('tells the assignee and the Project managers once per new mark, without any amount', async () => {
    await withAuditTable(async () => {
      const { store, usage, earlier, projectOptions } = await configureSpentWorkItem(5_000_000)
      projectOptions.projectMembers = {
        refero: [
          { id: 'pm@example.com', role: 'manager' },
          { id: 'Lead@Example.com', role: 'manager' },
          { id: 'dev@example.com', role: 'member' },
        ],
      }
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      await expect(start('first-refusal')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(announcements).toHaveLength(1)
      const [first] = announcements
      expect(first).toMatchObject({
        eventType: 'agent-run.cost-limit-reached',
        actor: { id: 'system:agent-run-cost-limit', kind: 'system' },
        entityType: 'work-item-cost-limit',
        entityId: 'team/core-team/work-item-cost-limit/task-1',
        metadata: {
          teamId: 'core-team',
          issueId: 'task-1',
          projectId: 'refero',
          deepLink: expect.stringContaining('task-1'),
          notificationTitle: 'Agent cost limit reached',
          notificationCandidates: [
            { memberKey: 'demo@example.com', reason: 'agent-run-cost-limit' },
            { memberKey: 'pm@example.com', reason: 'agent-run-cost-limit' },
            { memberKey: 'lead@example.com', reason: 'agent-run-cost-limit' },
          ],
        },
      })
      // Neither the limit nor the cost is written anywhere in the event.
      expect(JSON.stringify(first)).not.toMatch(/5000000|MicroUsd/u)

      // A second refusal finds the mark and tells nobody again.
      await expect(start('second-refusal')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
      expect(announcements).toHaveLength(1)

      // Raising the limit lifts the mark; reaching the raised limit is a new mark and is told again.
      limitTeamCost(store, 6_000_000)
      await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'spent-more', [{
        ...createUsageBucket(earlier, 1_000_000),
        bucketStart: formatUsageBucketStart(Date.parse(earlier.startedAt) + 120_000),
      }])
      await expect(start('raised-refusal')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
      expect(announcements).toHaveLength(2)
      expect(announcements[1]?.eventId).not.toBe(first?.eventId)
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 6_000_000 })
    })
  })

  test('tells nobody while the cost is still being counted, and once when the count reaches the limit', async () => {
    await withAuditTable(async () => {
      const { store, earlier } = await configureSpentWorkItem(0)
      // One page budget of usage under the limit, then the page that reaches it.
      serveUsagePages([{ run: earlier, pageCosts: [...Array.from({ length: WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 1 }, () => 1), 5_000_000] }])
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      await expect(start('still-counting')).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
      expect(announcements).toEqual([])

      await expect(start('counted')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(announcements).toHaveLength(1)
      await expect(start('counted-again')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
      expect(await checkCost(store)).toBe('reached')
      expect(announcements).toHaveLength(1)
    })
  })

  test('tells the Team managers of a Work Item without a Project', async () => {
    await withAuditTable(async () => {
      const { store, projectOptions } = await configureSpentWorkItem(5_000_000)
      projectOptions.unassignedIssue = true
      projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
      // Only the lead manages every Project of the Team.
      projectOptions.projectMembers = {
        refero: [{ id: 'pm@example.com', role: 'manager' }, { id: 'lead@example.com', role: 'manager' }],
        secret: [{ id: 'lead@example.com', role: 'manager' }, { id: 'other@example.com', role: 'manager' }],
      }
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      await expect(start('team-only')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
      expect(announcements).toHaveLength(1)
      expect(announcements[0]?.metadata).toEqual(expect.not.objectContaining({ projectId: expect.anything() }))
      expect(announcements[0]).toMatchObject({
        metadata: {
          notificationCandidates: [
            { memberKey: 'demo@example.com', reason: 'agent-run-cost-limit' },
            { memberKey: 'lead@example.com', reason: 'agent-run-cost-limit' },
          ],
        },
      })
    })
  })

  test('derives the announcement\'s event ID from the mark and its time, never from the limit', async () => {
    await withAuditTable(async () => {
      const at = new Date('2026-12-01T00:00:00.000Z')
      /**
       * Places a new mark on a fresh Work Item that spent past the limit.
       *
       * @param limitMicroUsd - Team limit the cost reached.
       * @param now - Time of the check.
       * @returns The event ID of the mark's announcement.
       */
      async function announce(limitMicroUsd: number, now: Date): Promise<unknown> {
        const { store } = await configureSpentWorkItem(9_000_000)
        limitTeamCost(store, limitMicroUsd)
        const announcements = captureCostLimitAnnouncements(store)
        const settings = await store.getSettings(workspaceId, 'core-team')
        expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(workspaceId, 'core-team', {
          workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com',
        }, settings, now))).check).toBe('newly-reached')
        expect(announcements).toHaveLength(1)
        return announcements[0]?.eventId
      }
      // Recipients read the event ID, so marks at different limits must not tell them apart.
      const first = await announce(5_000_000, at)
      expect(first).toEqual(expect.any(String))
      expect(await announce(6_000_000, at)).toBe(first)
      // Each mark is its own event.
      expect(await announce(5_000_000, new Date(at.getTime() + 1))).not.toBe(first)
    })
  })

  test('tells the members an Enterprise role makes managers of the Project or the Team, with or without a Project, and no manager row its role overrides', async () => {
    await withAuditTable(async () => {
      const at = '2026-12-01T00:00:00.000Z'
      const referoScope: EnterpriseRoleAssignment['scope'] = { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' }
      const teamScope: EnterpriseRoleAssignment['scope'] = { workspaceId, kind: 'team', targetId: 'core-team' }
      /**
       * Builds a direct role assignment of a member.
       *
       * @param principalId - Member key.
       * @param roleId - Assigned role.
       * @param scope - Where the role applies.
       * @returns The assignment.
       */
      const assign = (
        principalId: string,
        roleId: EnterpriseRoleAssignment['roleId'],
        scope: EnterpriseRoleAssignment['scope'],
      ): EnterpriseRoleAssignment => ({ workspaceId, assignmentId: principalId, principalKind: 'member', principalId, roleId, scope, source: 'direct' })
      const identity = new InMemoryEnterpriseIdentityClient()
      const readSnapshot = identity.getSnapshot.bind(identity)
      identity.getSnapshot = async (requestedWorkspaceId) => ({
        ...await readSnapshot(requestedWorkspaceId),
        customRoles: [
          {
            workspaceId, roleId: 'custom:project-steward', name: 'Project steward', permissions: ['projects.read', 'projects.manage'],
            guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
          },
          {
            workspaceId, roleId: 'custom:project-editor', name: 'Project editor',
            permissions: ['projects.read', 'projects.manage', 'work-items.read', 'work-items.write'],
            guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
          },
          {
            workspaceId, roleId: 'custom:team-admin', name: 'Team admin', permissions: ['teams.read', 'teams.manage', 'work-items.read', 'work-items.write'],
            guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
          },
          {
            workspaceId, roleId: 'custom:team-writer', name: 'Team writer', permissions: ['teams.manage', 'work-items.read', 'work-items.write'],
            guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
          },
          {
            workspaceId, roleId: 'custom:team-steward', name: 'Team steward', permissions: ['teams.read', 'teams.manage'],
            guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
          },
          {
            workspaceId, roleId: 'custom:work-item-writer', name: 'Work Item writer', permissions: ['work-items.read', 'work-items.write'],
            guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
          },
        ],
        roleAssignments: [
          assign('project-lead@example.com', 'project:manager', referoScope),
          assign('project-viewer@example.com', 'project:viewer', referoScope),
          // Manages every Project through the Team, without managing the Team itself; the steward cannot
          // write Work Items, so cannot save a limit either.
          assign('steward@example.com', 'custom:project-steward', teamScope),
          assign('editor@example.com', 'custom:project-editor', teamScope),
          // Manages the Team, as a request's Team manager check reads it, without any Project role.
          assign('team-admin@example.com', 'custom:team-admin', teamScope),
          // Manages the Team but cannot read it, so opens only a Work Item of a Project.
          assign('team-writer@example.com', 'custom:team-writer', teamScope),
          assign('elsewhere@example.com', 'team:manager', { workspaceId, kind: 'team', targetId: 'other-team' }),
          // Manage in one role and write Work Items in another, which a request combines.
          assign('split-project@example.com', 'custom:project-steward', referoScope),
          { ...assign('split-project@example.com', 'custom:work-item-writer', referoScope), assignmentId: 'split-project-writer' },
          assign('split-team@example.com', 'custom:team-steward', teamScope),
          { ...assign('split-team@example.com', 'custom:work-item-writer', teamScope), assignmentId: 'split-team-writer' },
          // Manages the Team and writes Work Items only on refero, which the limit endpoint combines for a
          // Work Item of refero; without `projects.manage` the Project's managers do not include them.
          assign('team-refero-writer@example.com', 'custom:team-steward', teamScope),
          { ...assign('team-refero-writer@example.com', 'custom:work-item-writer', referoScope), assignmentId: 'team-refero-writer-writer' },
        ],
      })
      /**
       * Places a new mark on the Work Item and reads whom its announcement tells.
       *
       * @param projectId - Project of the Work Item, or undefined for none.
       * @param teamProjects - Projects of the Team.
       * @returns The member keys told, sorted.
       */
      async function tell(projectId: string | undefined, teamProjects: Array<{ id: string; name: string; tone: 'blue' }>): Promise<string[]> {
        const { store, projectOptions } = await configureSpentWorkItem(5_000_000)
        projectOptions.teamProjects = teamProjects
        // A manager row counts for a member no Enterprise role governs, but not for one whose role only reads.
        projectOptions.projectMembers = {
          refero: [{ id: 'Row-Manager@example.com', role: 'manager' }, { id: 'project-viewer@example.com', role: 'manager' }],
        }
        setTestAppDependencies({ enterpriseIdentity: identity })
        limitTeamCost(store, 5_000_000)
        const announcements = captureCostLimitAnnouncements(store)
        const settings = await store.getSettings(workspaceId, 'core-team')
        expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(workspaceId, 'core-team', {
          workItemId: 'task-1', generation: workItemGeneration, projectId, assigneeUserId: 'demo@example.com',
        }, settings, new Date()))).check).toBe('newly-reached')
        const metadata = announcements[0]?.metadata
        const candidates: unknown[] = isRecord(metadata) && Array.isArray(metadata.notificationCandidates) ? metadata.notificationCandidates : []
        return candidates.flatMap((candidate) => isRecord(candidate) && typeof candidate.memberKey === 'string' ? [candidate.memberKey] : []).sort()
      }
      const refero: { id: string; name: string; tone: 'blue' } = { id: 'refero', name: 'Refero', tone: 'blue' }

      expect(await tell('refero', [refero]))
        .toEqual(['demo@example.com', 'editor@example.com', 'project-lead@example.com', 'row-manager@example.com', 'split-project@example.com',
          'split-team@example.com', 'team-admin@example.com', 'team-refero-writer@example.com', 'team-writer@example.com'])
      // Without a Project, the limit endpoint reads an Enterprise role only through `teams.manage` on the
      // Team, so only the manager rows of every Project count besides the Team grant, which must also read the Team.
      expect(await tell(undefined, [refero]))
        .toEqual(['demo@example.com', 'row-manager@example.com', 'split-team@example.com', 'team-admin@example.com'])
      // A Team without Projects is managed only through the Team grant, which may raise the limit.
      expect(await tell(undefined, [])).toEqual(['demo@example.com', 'split-team@example.com', 'team-admin@example.com'])
    })
  })

  test('tells the members who manage the Team through an OrgUnit role, and nobody whose OrgUnit leaves the Team out', async () => {
    await withAuditTable(async () => {
      /**
       * Builds a direct OrgUnit-scoped role assignment of a member.
       *
       * @param principalId - Member key.
       * @param orgUnitId - OrgUnit the role applies to, Teams below it included.
       * @returns The assignment.
       */
      const assignOrgUnit = (principalId: string, orgUnitId: string): EnterpriseRoleAssignment => ({
        workspaceId, assignmentId: principalId, principalKind: 'member', principalId, roleId: 'org-unit:manager',
        scope: { workspaceId, kind: 'org-unit', targetId: orgUnitId }, source: 'direct',
      })
      const identity = new InMemoryEnterpriseIdentityClient()
      const readSnapshot = identity.getSnapshot.bind(identity)
      identity.getSnapshot = async (requestedWorkspaceId) => ({
        ...await readSnapshot(requestedWorkspaceId),
        roleAssignments: [
          // Manages `core-team` through the OrgUnit above it, with no Project manager row at all.
          assignOrgUnit('dept-manager@example.com', 'sales'),
          // Manages the OrgUnit that owns `core-team`'s parent, so the Team is below it as well.
          assignOrgUnit('division-manager@example.com', 'japan'),
          // Manages another branch of the tree, which does not reach `core-team`.
          assignOrgUnit('other-dept@example.com', 'ops'),
          // Names an OrgUnit the structure does not have, so it reaches no Team.
          assignOrgUnit('unknown-dept@example.com', 'gone'),
        ],
      })
      /**
       * Places a new mark on the Work Item and reads whom its announcement tells.
       *
       * @param projectId - Project of the Work Item, or undefined for none.
       * @returns The member keys told, sorted.
       */
      async function tellThroughOrgUnit(projectId: string | undefined): Promise<string[]> {
        const { store, projectOptions } = await configureSpentWorkItem(5_000_000)
        projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
        projectOptions.additionalTeams = [{ id: 'ops-team', name: 'Ops', projects: [] }]
        projectOptions.orgStructure = {
          orgUnits: [
            { id: 'japan', name: 'Japan' },
            { id: 'sales', name: 'Sales', parentId: 'japan' },
            { id: 'ops', name: 'Ops' },
          ],
          teamAssignments: [{ orgUnitId: 'sales', teamId: 'core-team' }, { orgUnitId: 'ops', teamId: 'ops-team' }],
          revision: 1,
          updatedAt: '2026-12-01T00:00:00.000Z',
        }
        configureFakeProjectClients(true, projectOptions)
        setTestAppDependencies({ enterpriseIdentity: identity })
        limitTeamCost(store, 5_000_000)
        const announcements = captureCostLimitAnnouncements(store)
        const settings = await store.getSettings(workspaceId, 'core-team')
        expect((await runWithTestAppDependencies(() => markWorkItemAgentCostLimitWhenReached(workspaceId, 'core-team', {
          workItemId: 'task-1', generation: workItemGeneration, projectId, assigneeUserId: 'demo@example.com',
        }, settings, new Date()))).check).toBe('newly-reached')
        const metadata = announcements[0]?.metadata
        const candidates: unknown[] = isRecord(metadata) && Array.isArray(metadata.notificationCandidates) ? metadata.notificationCandidates : []
        return candidates.flatMap((candidate) => isRecord(candidate) && typeof candidate.memberKey === 'string' ? [candidate.memberKey] : []).sort()
      }
      // `org-unit:manager` manages and writes every Team of its subtree, so the limit endpoint accepts it
      // for a Work Item with and without a Project.
      expect(await tellThroughOrgUnit('refero'))
        .toEqual(['demo@example.com', 'dept-manager@example.com', 'division-manager@example.com'])
      expect(await tellThroughOrgUnit(undefined))
        .toEqual(['demo@example.com', 'dept-manager@example.com', 'division-manager@example.com'])
    })
  })

  test('keeps refusing when the announcement cannot be written, and announces with the next check', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000)
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      const mark = store.markWorkItemCostLimitReached.bind(store)
      let failing = true
      store.markWorkItemCostLimitReached = async (...args) => {
        // The event write fails, so the transaction places no mark either.
        if (failing) throw new InMemoryTransactionCanceledError([{ Code: 'None' }, { Code: 'ValidationError' }])
        return mark(...args)
      }
      const warnings: unknown[][] = []
      const warn = console.warn
      console.warn = (...values: unknown[]) => {
        warnings.push(values)
      }
      try {
        const refusal = await start('announce-failed').catch((error: unknown) => error)
        expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      } finally {
        console.warn = warn
      }
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect(JSON.stringify(warnings)).not.toMatch(/5000000|demo@example\.com/u)

      failing = false
      await expect(start('announce-retried')).rejects.toMatchObject({ reason: 'cost_limit_exceeded' })
      expect(announcements).toHaveLength(1)
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
    })
  })

  test('refuses a resume when another run came and went while the Work Item\'s cost was counted (ADR 0149)', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store, usage } = await configureSpentWorkItem(3_000_000, 'started')
    limitTeamCost(store, 5_000_000)
    const getClaim = store.getClaim.bind(store)
    let raced = false
    /**
     * Resumes and pauses another run of the Work Item, with usage of its own, once the cost check has
     * read the run history and before the resume reads the newest run.
     *
     * @param args - Scope of the claim read.
     * @returns The claim, when one holds the Work Item.
     */
    store.getClaim = async (...args: Parameters<typeof getClaim>) => {
      if (!raced) {
        raced = true
        const paused = finishAgentRun(createActiveAgentRun({
          directoryId: workspaceId,
          teamId: 'core-team',
          workItemId: 'task-1',
          workItemGeneration,
          assigneeUserId: 'demo@example.com',
          start: readStartAgentRunRequest({
            expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-3',
          }),
          credentialId: 'agent-key',
          startRevision: 2,
          leaseMinutes: 30,
          now: new Date(Date.now() - 5 * 60_000),
        }), 'paused', 'agent', new Date())
        store.seed(paused)
        await usage.recordBatch(workspaceId, paused.assigneeUserId, 'raced', [createUsageBucket(paused, 3_000_000)])
      }
      return getClaim(...args)
    }
    /**
     * Resumes the Work Item from another instance.
     *
     * @param key - Idempotency key.
     * @returns The resume response.
     */
    const resume = (key: string) => runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // The resume must not follow a run whose own cost no page of its check read.
    const conflict = await resume('resume-raced').catch((error: unknown) => error)
    expect(conflict).toMatchObject({ category: 'conflict', status: 409 })
    expect(conflict instanceof Error ? conflict.message : '').toMatch(/Another run started on the Work Item/)
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()

    // The retry counts that run too and finds the Work Item over its limit.
    await expect(resume('resume-retry')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
  })

  test('refuses a resume when the agent closed the run it follows past its lease while the cost was counted (ADR 0149)', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store, usage } = await configureSpentWorkItem(1_000_000, 'started')
    // The run the resume would follow went quiet, so its lease ran out half an hour ago and the count
    // ends its range there, leaving the usage stamped after the lease out of the Work Item's cost.
    const stalled = seedActiveRun(store, 60)
    await usage.recordBatch(workspaceId, stalled.assigneeUserId, 'stalled', [
      createUsageBucket(stalled, 1_000_000),
      createUsageBucket(stalled, 3_000_000, 35 * 60),
    ])
    limitTeamCost(store, 3_000_000)
    const getClaim = store.getClaim.bind(store)
    let raced = false
    /**
     * Closes the stalled run as the agent itself, twenty minutes past its lease, once the cost check has
     * read the run history and before the resume reads the claim.
     *
     * @param args - Scope of the claim read.
     * @returns The claim, when one holds the Work Item.
     */
    store.getClaim = async (...args: Parameters<typeof getClaim>) => {
      if (!raced) {
        raced = true
        store.seed(finishAgentRun(stalled, 'completed', 'agent', new Date(Date.parse(stalled.startedAt) + 50 * 60_000)))
        store.state.claims.delete(`${workspaceId}|core-team|task-1`)
      }
      return getClaim(...args)
    }
    /**
     * Resumes the Work Item from another instance.
     *
     * @param key - Idempotency key.
     * @returns The resume response.
     */
    const resume = (key: string) => runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    // The finish moved the run's range over usage already stored that no page of the check read, so the
    // resume must not follow it on a cost counted to the lease.
    const conflict = await resume('resume-closed-late').catch((error: unknown) => error)
    expect(conflict).toMatchObject({ category: 'conflict', status: 409 })
    expect(conflict instanceof Error ? conflict.message : '').toMatch(/closed after its lease/)
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()

    // The retry counts the run to its finish and finds the Work Item over its limit.
    await expect(resume('resume-closed-retry')).rejects.toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
  })

  test('lets a resume follow a run the agent closed within its lease while the cost was counted (ADR 0149)', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store, usage } = await configureSpentWorkItem(1_000_000, 'started')
    // The run still holds its lease, so the count reads its range to a lease that ends after the check.
    const active = seedActiveRun(store, 10)
    await usage.recordBatch(workspaceId, active.assigneeUserId, 'active', [createUsageBucket(active, 1_000_000)])
    limitTeamCost(store, 5_000_000)
    const getClaim = store.getClaim.bind(store)
    let raced = false
    /**
     * Closes the run as the agent itself, within its lease, once the cost check has read the run history
     * and before the resume reads the claim.
     *
     * @param args - Scope of the claim read.
     * @returns The claim, when one holds the Work Item.
     */
    store.getClaim = async (...args: Parameters<typeof getClaim>) => {
      if (!raced) {
        raced = true
        store.seed(finishAgentRun(active, 'completed', 'agent', new Date(Date.parse(active.startedAt) + 5 * 60_000)))
        store.state.claims.delete(`${workspaceId}|core-team|task-1`)
      }
      return getClaim(...args)
    }
    // A finish within the lease only ends the range earlier, so the cost counted to the lease held every
    // row the run is charged with and the resume is not refused.
    const resumed = await runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime: 'codex', agentName: 'Codex', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: 'resume-closed-early', idempotencyKey: 'resume-closed-early' },
      { credentialId: 'agent-key', idempotencyKey: 'resume-closed-early', requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    expect(resumed.run).toMatchObject({ workItemId: 'task-1', state: 'active' })
    expect(resumed.resumedFromRun).toMatchObject({ runId: active.runId, outcome: 'completed' })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toMatchObject({ runId: resumed.run.runId })
  })

  test('asks for no late usage sequence past the deadline and counts no run whose sequence it missed (ADR 0149)', async () => {
    const { store, earlier } = await configureSpentWorkItem(0, 'started')
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // One run per member, as many as the sequence reads a check keeps in flight, so the run of the
    // earlier member, which the check reads last, needs a read of its own.
    for (const [index, member] of Array.from({ length: 10 }, (_, at) => `member-${at}@example.com`).entries()) {
      const run = createActiveAgentRun({
        directoryId: workspaceId,
        teamId: 'core-team',
        workItemId: 'task-1',
        workItemGeneration,
        assigneeUserId: member,
        start: readStartAgentRunRequest({
          expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: `laptop-${index}`,
        }),
        credentialId: 'agent-key',
        startRevision: 2,
        leaseMinutes: 30,
        now: new Date(Date.now() - (index + 2) * 60_000),
      })
      store.seed(finishAgentRun(run, 'paused', 'agent', new Date(Date.now() - (index + 1) * 60_000)))
    }
    const asked: string[] = []
    /**
     * Answers a sequence read after the deadline of the check has passed.
     *
     * @param directoryId - Workspace ID.
     * @param memberKey - Member whose sequence is read.
     * @returns No late usage.
     */
    usage.readLateUsageSequence = async (directoryId: string, memberKey: string) => {
      asked.push(memberKey)
      await new Promise((resolve) => setTimeout(resolve, 80))
      return 0
    }
    // The saved progress of the earlier run would carry the Work Item over the limit, but only a check
    // that read its member's sequence may trust it.
    await store.saveWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1', workItemGeneration, [{
      runId: earlier.runId, bucketStart: formatUsageBucketStart(Date.parse(earlier.startedAt)), costMicroUsd: 5_000_000, lateUsageSequence: 0,
    }], 0, new Date())
    limitTeamCost(store, 5_000_000)
    expect(await checkCost(store, new Date(), AbortSignal.timeout(20))).toBe('counting')
    expect(asked).toHaveLength(10)
    expect(asked).not.toContain(earlier.assigneeUserId)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('bounds the cost check of a start, resume, or take over and answers it as retryable (ADR 0149)', async () => {
    const { store } = await configureSpentWorkItem(0, 'started')
    const usage = new InMemoryAgentRunUsageStore()
    let pagesAsked = 0
    /**
     * Serves pages that each leave more to read, every page after the first answering only after the
     * deadline, like a slow usage read.
     *
     * @yields Pages of a small cost.
     */
    usage.readMemberCostPages = async function* () {
      const bucketStart = formatUsageBucketStart(Date.now() - 3_600_000)
      for (;;) {
        pagesAsked += 1
        if (pagesAsked > 1) await new Promise((resolve) => setTimeout(resolve, 100))
        yield { costMicroUsd: 1, resumeFrom: { bucketStart, costBeforeMicroUsd: 0, recordKey: `${bucketStart}#hash#model` } }
      }
    }
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    /**
     * Decides whether a new run may start on the Work Item, within the given deadline.
     *
     * @param timeoutMs - Milliseconds the check may take.
     * @returns What the caller's commit must still find.
     */
    const enforce = (timeoutMs: number) => runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(), timeoutMs,
    ))
    const counting = await enforce(20).catch((error: unknown) => error)
    expect(counting).toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(counting instanceof Error ? counting.message : '').toMatch(/still being counted/)
    expect(pagesAsked).toBe(2)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // A run listing the deadline stops answers the same way, instead of failing the request with the
    // deadline's own error.
    const listWorkItemRuns = store.listWorkItemRuns.bind(store)
    /**
     * Lists one slow page of runs and reports more to come, like the history of a Work Item with many runs.
     *
     * @param args - Scope, cursor, and page size of the listing.
     * @returns The page, with a cursor the next page would continue from.
     */
    let deadline: AbortSignal | undefined
    store.listWorkItemRuns = async (...args: Parameters<typeof listWorkItemRuns>) => {
      deadline = args[5]
      await new Promise((resolve) => setTimeout(resolve, 60))
      return { ...await listWorkItemRuns(...args), nextCursor: 'more' }
    }
    await expect(enforce(20)).rejects.toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    // The deadline aborts with a plain AbortError, which the AWS SDK gives the request up for instead of
    // retrying it; a TimeoutError reason would be read through the abort error's cause as transient.
    const reason = deadline?.reason
    expect(reason instanceof Error ? reason.name : '').toBe('AbortError')
  })

  test('reads each finished run of a Work Item once over the retries of a check its deadline cut, so a Work Item with many one-page runs reaches a verdict (ADR 0149)', async () => {
    const { store, earlier } = await configureSpentWorkItem(0, 'started')
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // Finished runs of the last hours, each of its own instance and each with usage that fits in one
    // page, as a Work Item many short runs worked on has. Every range ended well before the margin bound.
    const newer = Array.from({ length: 29 }, (_unused, index) => {
      const startedAt = new Date(Date.now() - (100 + index) * 60_000)
      const run = finishAgentRun(createActiveAgentRun({
        directoryId: workspaceId,
        teamId: 'core-team',
        workItemId: 'task-1',
        workItemGeneration,
        assigneeUserId: 'demo@example.com',
        start: readStartAgentRunRequest({
          expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: `laptop-one-page-${index}`,
        }),
        credentialId: 'agent-key',
        startRevision: 3 + index,
        leaseMinutes: 30,
        now: startedAt,
      }), 'paused', 'agent', new Date(startedAt.getTime() + 30_000))
      store.seed(run)
      return run
    })
    // In the order the runs are listed, newest first, which is the order the progress row keeps.
    const runs = [...newer, earlier]
    const readInstances: string[] = []
    const servedInstances: string[] = []
    let readsInCheck = 0
    /**
     * Serves one page that leaves nothing to read for the first two runs of each check, and answers
     * nothing for the runs after them until the check's deadline gives the query up, so a page served
     * after the deadline can never be counted or saved.
     *
     * @param directoryId - Workspace ID.
     * @param memberKey - Member whose usage is read.
     * @param instanceIdHash - Agent instance of the run being read.
     * @param from - First bucket start of the range.
     * @param until - Bucket start where the range ends.
     * @param afterRecordKey - Sort key the read starts after.
     * @param signal - Deadline of the check.
     * @yields The run's only page, for the runs read before the deadline.
     */
    usage.readMemberCostPages = async function* (
      directoryId: string,
      memberKey: string,
      instanceIdHash: string,
      from: string,
      until: string | undefined,
      afterRecordKey?: string,
      signal?: AbortSignal,
    ) {
      readsInCheck += 1
      readInstances.push(instanceIdHash)
      if (readsInCheck > 2) await hangUntilAborted(signal)
      servedInstances.push(instanceIdHash)
      yield { costMicroUsd: 100_000 }
    }
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    /**
     * Decides whether a new run may start on the Work Item, within a deadline the check cannot keep
     * while runs are left to read.
     *
     * @returns What the caller's commit must still find, or the refusal it threw.
     */
    const enforce = async () => {
      readsInCheck = 0
      return await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
        workspaceId, 'core-team',
        { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
        settings, new Date(), 25,
      )).catch((error: unknown) => error)
    }

    // The first check is cut before it read every run, and each retry reads the runs left over: the
    // runs read to the end of their settled ranges are counted from their checkpoints alone.
    const counting = await enforce()
    expect(counting).toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    const askedByFirstCheck = [...readInstances]
    const servedByFirstCheck = [...servedInstances]
    expect(servedByFirstCheck).toHaveLength(2)
    expect(askedByFirstCheck.length).toBeGreaterThan(servedByFirstCheck.length)
    // Only the runs whose page answered before the deadline are checkpointed; a query the deadline gave
    // up leaves its run to the next check, however late the page it was serving would have arrived.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual(servedByFirstCheck.map((instanceIdHash) => {
        const run = runs.find((candidate) => candidate.instanceIdHash === instanceIdHash)
        if (run === undefined) throw new Error('A page was served for a run the Work Item does not have.')
        return readToEndCheckpoint(run, 100_000)
      }))

    // The next check reads the run the deadline stopped again and reads none of the runs it counted.
    let admission: unknown = await enforce()
    const askedBySecondCheck = readInstances.slice(askedByFirstCheck.length)
    expect(askedBySecondCheck).toContain(askedByFirstCheck[servedByFirstCheck.length])
    for (const instanceIdHash of servedByFirstCheck) expect(askedBySecondCheck).not.toContain(instanceIdHash)

    for (let attempt = 0; attempt < runs.length && admission instanceof Error; attempt += 1) admission = await enforce()
    expect(admission).toMatchObject({ counted: true })

    // No run was served twice, so the retries moved on instead of reading the same first pages again.
    expect(servedInstances).toHaveLength(new Set(servedInstances).size)
    expect(new Set(servedInstances)).toEqual(new Set(runs.map((run) => run.instanceIdHash)))
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual(runs.map((run) => readToEndCheckpoint(run, 100_000)))
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('gives up a usage query the deadline stops and saves the progress of the runs read before it (ADR 0149)', async () => {
    const { store, earlier } = await configureSpentWorkItem(0, 'started')
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    // A newer finished run of its own instance, whose range ended well before the margin bound, so the
    // check reads it and the earlier run at once.
    const startedAt = new Date(Date.now() - 100 * 60_000)
    const hanging = finishAgentRun(createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-hanging',
      }),
      credentialId: 'agent-key',
      startRevision: 3,
      leaseMinutes: 30,
      now: startedAt,
    }), 'paused', 'agent', new Date(startedAt.getTime() + 30_000))
    store.seed(hanging)
    /**
     * Serves one page for every run but the hanging one, whose query answers only once the deadline
     * gives it up, like a slow DynamoDB query the SDK aborts in flight.
     *
     * @param directoryId - Workspace ID.
     * @param memberKey - Member whose usage is read.
     * @param instanceIdHash - Agent instance of the run being read.
     * @param from - First bucket start of the range.
     * @param until - Bucket start where the range ends.
     * @param afterRecordKey - Sort key the read starts after.
     * @param signal - Deadline of the check.
     * @yields The run's only page.
     */
    usage.readMemberCostPages = async function* (
      directoryId: string,
      memberKey: string,
      instanceIdHash: string,
      from: string,
      until: string | undefined,
      afterRecordKey?: string,
      signal?: AbortSignal,
    ) {
      if (instanceIdHash === hanging.instanceIdHash) await hangUntilAborted(signal)
      yield { costMicroUsd: 100_000 }
    }
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const askedAt = Date.now()
    const counting = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(), 30,
    )).catch((error: unknown) => error)

    // The answer comes at the deadline instead of waiting for the query it gave up, and the query it
    // gave up is reported as a check still counting, not as a failure of the request.
    expect(Date.now() - askedAt).toBeLessThan(1_000)
    expect(counting).toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(counting instanceof Error ? counting.message : '').toMatch(/still being counted/)

    // The run the check did read to the end of its settled range keeps its whole cost, so the retry
    // reads no page of it and only the run left over is read again.
    expect((await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1'))?.runs)
      .toEqual([readToEndCheckpoint(earlier, 100_000)])
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('answers as retryable when the deadline gives up the sequence read or the newest run\'s read (ADR 0149)', async () => {
    const { store } = await configureSpentWorkItem(0, 'started')
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage, transactions })
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    /**
     * Decides whether a new run may start on the Work Item, within a deadline no read of the check keeps.
     *
     * @returns What the caller's commit must still find, or the refusal it threw.
     */
    const enforce = async () => await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(), 30,
    )).catch((error: unknown) => error)

    // The late usage sequence is read before any page, so a read of it the deadline gives up leaves the
    // member's runs unread and the check still counting.
    const readLateUsageSequence = usage.readLateUsageSequence.bind(usage)
    /**
     * Answers only once the deadline gives the sequence read up.
     *
     * @param _directoryId - Workspace ID.
     * @param _memberKey - Member whose sequence is read.
     * @param signal - Deadline of the check.
     * @returns Never; it rejects at the deadline.
     */
    usage.readLateUsageSequence = async (_directoryId: string, _memberKey: string, signal?: AbortSignal) =>
      await hangUntilAborted(signal)
    const askedAt = Date.now()
    expect(await enforce()).toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(Date.now() - askedAt).toBeLessThan(1_000)
    // No run was read, so no checkpoint moved and nothing was saved.
    expect(await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    usage.readLateUsageSequence = readLateUsageSequence

    // The newest run is read before the runs are listed, and the deadline starts before it, so a read of
    // it that answers nothing is given up too instead of holding the whole request.
    /**
     * Answers only once the deadline gives the newest run's read up.
     *
     * @param _directoryId - Workspace ID.
     * @param _teamId - Team ID.
     * @param _workItemId - Work Item ID.
     * @param signal - Deadline of the check.
     * @returns Never; it rejects at the deadline.
     */
    store.getLatestRunId = async (_directoryId: string, _teamId: string, _workItemId: string, signal?: AbortSignal) =>
      await hangUntilAborted(signal)
    const latestAskedAt = Date.now()
    const counting = await enforce()
    expect(Date.now() - latestAskedAt).toBeLessThan(1_000)
    expect(counting).toMatchObject({ category: 'temporarily_unavailable', status: 503 })
    expect(counting instanceof Error ? counting.message : '').toMatch(/still being counted/)
  })

  test('answers a start whose progress save never finishes, within the wait for that write (ADR 0149)', async () => {
    const { store, earlier } = await configureSpentWorkItem(0, 'started')
    serveUsagePages([{ run: earlier, pageCosts: [100_000] }])
    setTestAppDependencies({ transactions })
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    let saves = 0
    /**
     * Never answers, like a conditional update the table left in flight. The writes carry no deadline,
     * so only the check's wait for them can end this.
     *
     * @returns Never; the promise stays pending.
     */
    store.saveWorkItemCostReadProgress = async () => {
      saves += 1
      return await new Promise<never>(() => undefined)
    }
    const askedAt = Date.now()
    const admission = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(), 10_000, 30,
    ))
    // The check read every run under the limit, so the run starts on that verdict without the save.
    expect(admission).toMatchObject({ counted: true })
    expect(Date.now() - askedAt).toBeLessThan(1_000)
    expect(saves).toBe(1)
  })

  test('refuses a start as reached whether its mark never finishes writing or fails (ADR 0149)', async () => {
    const { store } = await configureSpentWorkItem(5_000_000, 'started')
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
    let marks = 0
    /**
     * Never answers, like a conditional update the table left in flight.
     *
     * @returns Never; the promise stays pending.
     */
    store.markWorkItemCostLimitReached = async () => {
      marks += 1
      return await new Promise<never>(() => undefined)
    }
    const askedAt = Date.now()
    const refusal = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
    )).catch((error: unknown) => error)
    // The cost reached the limit whether or not the mark landed, so the run is refused all the same
    // instead of waiting for the write until the API Lambda's own timeout.
    expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(Date.now() - askedAt).toBeLessThan(1_000)
    expect(marks).toBe(1)

    // A mark that fails before the wait runs out is told apart from one that never answered: telling
    // people may not decide whether the Work Item is limited, so the failure is logged as a write that
    // could not be made, not as a wait that ran out. The refusal still stands as the cost decided it,
    // since a throttled mark must not turn the 409 into a retryable 503.
    /**
     * Fails like throttled storage.
     *
     * @returns Never; always rejects.
     */
    store.markWorkItemCostLimitReached = async () => {
      throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
    }
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    let failed: unknown
    try {
      failed = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
        workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
      )).catch((error: unknown) => error)
    } finally {
      console.warn = originalWarn
    }
    expect(failed).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(warnings.flat()).toContain('The Work Item AI cost limit mark and its notification could not be written.')
    expect(warnings.flat()).not.toContain('The AI cost limit mark of a Work Item did not finish writing within its wait.')
  })

  test('refuses a start as reached whether the Project re-record of a mark in effect fails or never answers (ADR 0149)', async () => {
    const { store } = await configureSpentWorkItem(5_000_000, 'started')
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const placed = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(), 10_000, 30,
    )).catch((error: unknown) => error)
    expect(placed).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    // The Work Item has since moved, so the next check records the mark's Project again.
    const moved = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'other-project', assigneeUserId: 'demo@example.com' }

    // The mark itself decides the answer, so a record that fails before the wait runs out is logged and
    // the next check writes it again: a throttled record must not turn the settled 409 into a retryable
    // 503.
    let records = 0
    /**
     * Fails like throttled storage.
     *
     * @returns Never; always rejects.
     */
    store.recordWorkItemCostLimitProject = async () => {
      records += 1
      throw new AgentRunError('temporarily_unavailable', 'Agent Run storage is temporarily unavailable.')
    }
    const failed = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', moved, settings, new Date(), 10_000, 30,
    )).catch((error: unknown) => error)
    expect(failed).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    // The refusal came from the mark whose Project this check tried to bring up to date, not from a
    // count that reached the limit again and would have recorded no Project at all.
    expect(records).toBe(1)

    /**
     * Never answers, like a conditional update the table left in flight.
     *
     * @returns Never; the promise stays pending.
     */
    store.recordWorkItemCostLimitProject = async () => {
      records += 1
      return await new Promise<never>(() => undefined)
    }
    const askedAt = Date.now()
    const refusal = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team', moved, settings, new Date(), 10_000, 30,
    )).catch((error: unknown) => error)
    // The mark already decides the answer, so a record the check stopped waiting for refuses as reached.
    expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(Date.now() - askedAt).toBeLessThan(1_000)
    expect(records).toBe(2)
  })

  test('refuses a start within the mark\'s own wait when the read of its recipients never answers (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const settings = await store.getSettings(workspaceId, 'core-team')
      const announcements = captureCostLimitAnnouncements(store)
      const identity = new InMemoryEnterpriseIdentityClient()
      let snapshotReads = 0
      /**
       * Never answers, like an Enterprise snapshot read left in flight. Reading who a new mark tells
       * carries no deadline of its own, so only the wait for the mark's write can end this.
       *
       * @returns Never; the promise stays pending.
       */
      identity.getSnapshot = async () => {
        snapshotReads += 1
        return await new Promise<never>(() => undefined)
      }
      setTestAppDependencies({ enterpriseIdentity: identity })
      const askedAt = Date.now()
      const refusal = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
        workspaceId, 'core-team', { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
        settings, new Date(), 10_000, 30,
      )).catch((error: unknown) => error)

      // The recipients are read inside the wait for the mark's write, so the read cannot push the
      // refusal past that wait, however long it takes to answer.
      expect(snapshotReads).toBe(1)
      expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(Date.now() - askedAt).toBeLessThan(1_000)
      // The mark commits with its notification, so a wait that ran out before the read leaves neither:
      // the next check reads the cost again and tells the recipients once it places the mark.
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
      expect(announcements).toEqual([])
    })
  })

  test('marks a start as reached when the recipients cannot be read, and announces the mark once later (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const settings = await store.getSettings(workspaceId, 'core-team')
      const announcements = captureCostLimitAnnouncements(store)
      const identity = new InMemoryEnterpriseIdentityClient()
      const readSnapshot = identity.getSnapshot.bind(identity)
      let failSnapshot = true
      /**
       * Fails like a throttled Enterprise snapshot read while the test asks it to.
       *
       * @param requestedWorkspaceId - Workspace whose Enterprise state is read.
       * @returns The snapshot, once the test lets the read through.
       */
      identity.getSnapshot = async (requestedWorkspaceId: string) => {
        if (failSnapshot) throw new Error('The Enterprise snapshot is temporarily unavailable.')
        return await readSnapshot(requestedWorkspaceId)
      }
      setTestAppDependencies({ enterpriseIdentity: identity })
      const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
      /**
       * Checks the Work Item's cost as a start does, with the warnings it logs kept out of the output.
       *
       * @returns The refusal or the admission, and the warning messages the check wrote.
       */
      const start = async () => {
        const warnings: unknown[][] = []
        const originalWarn = console.warn
        console.warn = (...args: unknown[]) => { warnings.push(args) }
        try {
          const answer = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
            workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
          )).catch((error: unknown) => error)
          return { answer, warnings: warnings.flat() }
        } finally {
          console.warn = originalWarn
        }
      }

      // Telling people must not decide whether the Work Item is limited, so the mark is placed without
      // its announcement and records that it still owes one.
      const refused = await start()
      expect(refused.answer).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(refused.warnings)
        .toContain('The recipients of a Work Item AI cost limit mark could not be read, so the mark owes its notification.')
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ reachedLimitMicroUsd: 5_000_000, announcementPending: true })
      expect(announcements).toEqual([])

      // The next check trusts the mark without reading the runs again, and makes good on what it owes.
      failSnapshot = false
      const announced = await start()
      expect(announced.answer).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(announced.warnings).toEqual([])
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({
        eventType: 'agent-run.cost-limit-reached',
        metadata: {
          issueId: 'task-1',
          notificationCandidates: [{ memberKey: 'demo@example.com', reason: 'agent-run-cost-limit' }],
        },
      })
      const announcedRow = await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')
      expect(announcedRow).toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
      expect(announcedRow).not.toHaveProperty('announcementPending')

      // The mark owes nothing any more, so no later check tells anyone a second time.
      const again = await start()
      expect(again.answer).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(announcements).toHaveLength(1)

      // The Work Item was limited from the moment the cost reached the limit, whether or not anyone could
      // be told, as it was before a mark announced anything at all.
      expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
      expect(announcements).toHaveLength(1)
    })
  })

  test('makes good on an owed announcement from the cost-limited listing alone, once, without changing the list (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store, projectOptions } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      const announce = store.announceWorkItemCostLimitMark.bind(store)
      let failAnnouncement = true
      /**
       * Fails like a throttled announcement transaction while the test asks it to.
       *
       * @param args - Mark the announcement stands for, with the writes it commits.
       * @returns How the write ended, once the test lets it through.
       */
      store.announceWorkItemCostLimitMark = async (...args: Parameters<typeof announce>) => {
        if (failAnnouncement) throw new Error('The announcement transaction is temporarily unavailable.')
        return await announce(...args)
      }
      /**
       * Lists the cost-limited Work Items, with the warnings the listing logs kept out of the output.
       *
       * @returns The Work Item IDs the agent context reports.
       */
      const list = async () => {
        const originalWarn = console.warn
        console.warn = () => undefined
        try {
          return await costLimitedWorkItemIds()
        } finally {
          console.warn = originalWarn
        }
      }

      // Both marks were placed owing their announcement, because the recipients could not be read then.
      // The caller may view Refero but not Secret, so only the Work Item in Refero is theirs to list.
      projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
      projectOptions.detailAssignedProjectIds = { 'task-2': 'secret' }
      projectOptions.projectAccesses = [{ projectId: 'refero', role: 'viewer' }]
      for (const [workItemId, projectId] of [['task-1', 'refero'], ['task-2', 'secret']]) {
        await store.markWorkItemCostLimitReached(
          workspaceId, 'core-team', workItemId, workItemGeneration, undefined, projectId, 5_000_000, new Date(),
          undefined, [], [], true,
        )
      }

      // A listing whose own retry fails lists the Work Item exactly as it would otherwise, and the mark
      // still owes its announcement for the next listing to try.
      expect(await list()).toEqual(['task-1'])
      expect(announcements).toEqual([])
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ announcementPending: true })

      // Nobody touches the Work Item: its run is finished, agents skip it, and the Web view only reads.
      // The listing an agent's next `get_next_task` makes is what tells the assignee and the managers.
      failAnnouncement = false
      expect(await list()).toEqual(['task-1'])
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({
        eventType: 'agent-run.cost-limit-reached',
        metadata: {
          issueId: 'task-1',
          notificationCandidates: [{ memberKey: 'demo@example.com', reason: 'agent-run-cost-limit' }],
        },
      })
      const announcedRow = await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')
      expect(announcedRow).toMatchObject({ reachedLimitMicroUsd: 5_000_000 })
      expect(announcedRow).not.toHaveProperty('announcementPending')

      // The row owes nothing any more, so every later listing reads the recipients for nobody and the
      // assignee is told once. The mark in Secret is still owed: the listing announces only a Work Item
      // its own authorized read returned, so a caller who may not view the Project tells nobody about it.
      expect(await list()).toEqual(['task-1'])
      expect(announcements).toHaveLength(1)
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-2'))
        .toMatchObject({ announcementPending: true })
    })
  })

  test('makes good on at most a bounded number of owed announcements per cost-limited listing (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      const owing = WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS + 1
      for (let index = 0; index < owing; index += 1) {
        await store.markWorkItemCostLimitReached(
          workspaceId, 'core-team', `task-${index}`, workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
          undefined, [], [], true,
        )
      }
      const listed = Array.from({ length: owing }, (_, index) => `task-${index}`)

      // Each announcement reads the recipients, so one listing makes good on only the bound and leaves
      // the rest to the next listing; the list itself holds every marked Work Item all along.
      expect(await costLimitedWorkItemIds()).toEqual(listed)
      expect(announcements).toHaveLength(WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS)
      expect(await costLimitedWorkItemIds()).toEqual(listed)
      expect(announcements).toHaveLength(owing)

      // Once every mark has been announced, no listing tells anyone again.
      expect(await costLimitedWorkItemIds()).toEqual(listed)
      expect(announcements).toHaveLength(owing)
      for (const workItemId of listed) {
        expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', workItemId)).not.toHaveProperty('announcementPending')
      }
    })
  })

  test('makes good on an owed announcement of a mark past the bound of the cost-limited list (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      // Every mark before the last has been announced; only the one past the list's bound still owes it.
      const marks = WORK_ITEM_COST_LIMITED_LIST_MAX_IDS + 1
      const ids = Array.from({ length: marks }, (_, index) => `task-${String(index).padStart(5, '0')}`)
      for (const [index, workItemId] of ids.entries()) {
        await store.markWorkItemCostLimitReached(
          workspaceId, 'core-team', workItemId, workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
          undefined, [], [], index === marks - 1,
        )
      }

      // The list keeps its bound, and the mark past it is announced anyway, once.
      expect(await costLimitedWorkItemIds()).toEqual(ids.slice(0, WORK_ITEM_COST_LIMITED_LIST_MAX_IDS))
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ metadata: { issueId: ids[marks - 1] } })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', ids[marks - 1] ?? '')).not.toHaveProperty('announcementPending')
      await costLimitedWorkItemIds()
      expect(announcements).toHaveLength(1)
    })
  })

  test('starts the owed announcements of a cost-limited listing at a different mark per listing, so none holds the others back (ADR 0149)', () => {
    // A listing takes only the first few marks, so a fixed start behind marks the caller cannot view, or
    // whose announcement keeps failing, would never reach the marks after them; a random start reaches each.
    const marks = ['hidden-1', 'hidden-2', 'visible']
    expect(rotateOwingMarksOfCostLimitedListing(marks, 0)).toEqual(marks)
    expect(rotateOwingMarksOfCostLimitedListing(marks, 0.5)).toEqual(['hidden-2', 'visible', 'hidden-1'])
    expect(rotateOwingMarksOfCostLimitedListing(marks, 0.999)).toEqual(['visible', 'hidden-1', 'hidden-2'])
    expect(rotateOwingMarksOfCostLimitedListing([], 0.5)).toEqual([])
    for (let index = 0; index < marks.length; index += 1) {
      expect(rotateOwingMarksOfCostLimitedListing(marks, index / marks.length)[0]).toBe(marks[index])
    }
  })

  test('announces an owed mark behind two whose announcements keep failing, on the list or past its bound (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const settings = await store.getSettings(workspaceId, 'core-team')
      const announcements = captureCostLimitAnnouncements(store)
      const announce = store.announceWorkItemCostLimitMark.bind(store)
      const attempts: string[] = []
      /**
       * Fails for the first two marks however often they are tried.
       *
       * @param args - Mark the announcement stands for, with the writes it commits.
       * @returns How the write of any other mark ended.
       */
      store.announceWorkItemCostLimitMark = async (...args: Parameters<typeof announce>) => {
        attempts.push(args[2])
        if (args[2] === 'task-00000' || args[2] === 'task-00001') throw new Error('The announcement cannot be written.')
        return await announce(...args)
      }
      // The first three marks and the one past the list's bound still owe their announcement.
      const ids = Array.from({ length: WORK_ITEM_COST_LIMITED_LIST_MAX_IDS + 1 }, (_, index) => `task-${String(index).padStart(5, '0')}`)
      const pastBound = ids[ids.length - 1] ?? ''
      for (const [index, workItemId] of ids.entries()) {
        await store.markWorkItemCostLimitReached(
          workspaceId, 'core-team', workItemId, workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
          undefined, [], [], index < 3 || workItemId === pastBound,
        )
      }
      /**
       * Lists the cost-limited Work Items from a chosen start, with its warnings kept out of the output.
       *
       * @param random - Number in [0, 1) that picks the owed announcement to start at.
       * @returns The marks whose announcement this listing tried.
       */
      const attemptedFrom = async (random: number) => {
        attempts.length = 0
        const originalWarn = console.warn
        console.warn = () => undefined
        try {
          expect(await runWithTestAppDependencies(() => listCostLimitedWorkItemIdsForAgents(
            workspaceId, 'core-team', settings,
            async () => ({ projectId: 'refero', assigneeUserId: 'demo@example.com' }), undefined, undefined, random,
          ))).toEqual(ids.slice(0, WORK_ITEM_COST_LIMITED_LIST_MAX_IDS))
        } finally {
          console.warn = originalWarn
        }
        return [...attempts]
      }

      // Starting at the first mark spends the whole bound on the two that fail.
      expect(await attemptedFrom(0)).toEqual(['task-00000', 'task-00001'])
      expect(announcements).toEqual([])
      // The unread mark past the bound keeps its turn ahead of the authorized ones after it.
      expect(await attemptedFrom(0.75)).toEqual(expect.arrayContaining(['task-00000', pastBound]))
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ metadata: { issueId: pastBound } })
      // Three marks owe one now, and a start at the second reaches the third.
      expect(await attemptedFrom(0.5)).toEqual(['task-00001', 'task-00002'])
      expect(announcements).toHaveLength(2)
      expect(announcements[1]).toMatchObject({ metadata: { issueId: 'task-00002' } })
    })
  })

  test('announces a mark past the cost-limited list without waiting for the slow authorization of another, within the bound (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const settings = await store.getSettings(workspaceId, 'core-team')
      const announcements = captureCostLimitAnnouncements(store)
      const announce = store.announceWorkItemCostLimitMark.bind(store)
      const announced = Promise.withResolvers<void>()
      /**
       * Announces the mark and tells the test once it was written.
       *
       * @param args - Mark the announcement stands for, with the writes it commits.
       * @returns How the write ended.
       */
      store.announceWorkItemCostLimitMark = async (...args: Parameters<typeof announce>) => {
        const written = await announce(...args)
        announced.resolve()
        return written
      }
      const ids = Array.from({ length: WORK_ITEM_COST_LIMITED_LIST_MAX_IDS + 4 }, (_, index) => `task-${String(index).padStart(5, '0')}`)
      const [slow, failing, ...rest] = ids.slice(WORK_ITEM_COST_LIMITED_LIST_MAX_IDS)
      for (const [index, workItemId] of ids.entries()) {
        await store.markWorkItemCostLimitReached(
          workspaceId, 'core-team', workItemId, workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
          undefined, [], [], index >= WORK_ITEM_COST_LIMITED_LIST_MAX_IDS,
        )
      }
      const slowRead = Promise.withResolvers<void>()
      /**
       * Holds back the read of one mark past the bound until the test lets it through, and fails another.
       *
       * @param workItemId - Marked Work Item.
       * @returns The Work Item as the caller sees it.
       */
      const readVisible = async (workItemId: string) => {
        if (workItemId === slow) await slowRead.promise
        if (workItemId === failing) throw new Error('The Work Item cannot be read.')
        return { projectId: 'refero', assigneeUserId: 'demo@example.com' }
      }
      const originalWarn = console.warn
      console.warn = () => undefined
      try {
        const listing = runWithTestAppDependencies(() => listCostLimitedWorkItemIdsForAgents(
          workspaceId, 'core-team', settings, readVisible, 60_000, undefined, 0,
        ))
        // The slow read is let through only once another mark was announced, so an announcement that
        // waited for it would leave this wait to the listing's own horizon and find nothing written.
        await Promise.race([announced.promise, listing])
        expect(announcements.length).toBeGreaterThan(0)
        slowRead.resolve()
        expect(await listing).toEqual(ids.slice(0, WORK_ITEM_COST_LIMITED_LIST_MAX_IDS))
      } finally {
        slowRead.resolve()
        console.warn = originalWarn
      }
      // The two authorized first took the listing's room, so the slow one waits for a later listing.
      expect(announcements).toHaveLength(WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS)
      for (const workItemId of rest) {
        expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', workItemId)).not.toHaveProperty('announcementPending')
      }
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', slow ?? '')).toMatchObject({ announcementPending: true })
    })
  })

  test('announces a mark on the cost-limited list while the read of an earlier one past its bound is slow, within the bound (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const settings = await store.getSettings(workspaceId, 'core-team')
      const announcements = captureCostLimitAnnouncements(store)
      const announce = store.announceWorkItemCostLimitMark.bind(store)
      const announced = Promise.withResolvers<void>()
      /**
       * Announces the mark and tells the test once it was written.
       *
       * @param args - Mark the announcement stands for, with the writes it commits.
       * @returns How the write ended.
       */
      store.announceWorkItemCostLimitMark = async (...args: Parameters<typeof announce>) => {
        const written = await announce(...args)
        announced.resolve()
        return written
      }
      // The first two marks on the list and the two past its bound still owe their announcement.
      const ids = Array.from({ length: WORK_ITEM_COST_LIMITED_LIST_MAX_IDS + 2 }, (_, index) => `task-${String(index).padStart(5, '0')}`)
      const [slow = '', failing = ''] = ids.slice(WORK_ITEM_COST_LIMITED_LIST_MAX_IDS)
      for (const [index, workItemId] of ids.entries()) {
        await store.markWorkItemCostLimitReached(
          workspaceId, 'core-team', workItemId, workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
          undefined, [], [], index < 2 || index >= WORK_ITEM_COST_LIMITED_LIST_MAX_IDS,
        )
      }
      const slowRead = Promise.withResolvers<void>()
      /**
       * Holds back the read of one mark past the bound until the test lets it through, and fails the other.
       *
       * @param workItemId - Marked Work Item.
       * @returns The Work Item as the caller sees it.
       */
      const readVisible = async (workItemId: string) => {
        if (workItemId === slow) await slowRead.promise
        if (workItemId === failing) throw new Error('The Work Item cannot be read.')
        return { projectId: 'refero', assigneeUserId: 'demo@example.com' }
      }
      const originalWarn = console.warn
      console.warn = () => undefined
      try {
        // Half way is the slow mark, so the order is slow, failing, then the two on the list.
        const listing = runWithTestAppDependencies(() => listCostLimitedWorkItemIdsForAgents(
          workspaceId, 'core-team', settings, readVisible, 60_000, undefined, 0.5,
        ))
        // Were the mark on the list held back by the slow read, the listing would end first, with nothing written.
        await Promise.race([announced.promise, listing])
        expect(announcements).toHaveLength(1)
        expect(announcements[0]).toMatchObject({ metadata: { issueId: 'task-00000' } })
        slowRead.resolve()
        expect(await listing).toEqual(ids.slice(0, WORK_ITEM_COST_LIMITED_LIST_MAX_IDS))
      } finally {
        slowRead.resolve()
        console.warn = originalWarn
      }
      // The slow mark kept its place ahead of the second mark on the list, which waits for a later listing.
      expect(announcements).toHaveLength(WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS)
      expect(announcements[1]).toMatchObject({ metadata: { issueId: slow } })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-00001')).toMatchObject({ announcementPending: true })
    })
  })

  test('holds back the announcement while the limit is above the mark and sends it once the mark is back in effect (ADR 0149)', async () => {
    await withAuditTable(async () => {
      const { store } = await configureSpentWorkItem(5_000_000, 'started')
      limitTeamCost(store, 5_000_000)
      const announcements = captureCostLimitAnnouncements(store)
      const identity = new InMemoryEnterpriseIdentityClient()
      const readSnapshot = identity.getSnapshot.bind(identity)
      let failSnapshot = true
      /**
       * Fails like a throttled Enterprise snapshot read while the test asks it to.
       *
       * @param requestedWorkspaceId - Workspace whose Enterprise state is read.
       * @returns The snapshot, once the test lets the read through.
       */
      identity.getSnapshot = async (requestedWorkspaceId: string) => {
        if (failSnapshot) throw new Error('The Enterprise snapshot is temporarily unavailable.')
        return await readSnapshot(requestedWorkspaceId)
      }
      setTestAppDependencies({ enterpriseIdentity: identity })
      const subject = { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' }
      /**
       * Checks the Work Item's cost as a start does, with the warnings it logs kept out of the output.
       *
       * @returns The refusal or the admission.
       */
      const start = async () => {
        const originalWarn = console.warn
        console.warn = () => undefined
        try {
          // The Team limit changes between the checks, so each of them reads the settings as its request would.
          const settings = await store.getSettings(workspaceId, 'core-team')
          return await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
            workspaceId, 'core-team', subject, settings, new Date(), 10_000, 30,
          )).catch((error: unknown) => error)
        } finally {
          console.warn = originalWarn
        }
      }
      expect(await start()).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ announcementPending: true })

      // A limit above the mark lifts it, so the Work Item is not limited and nobody is told that it is:
      // the announcement belongs to a mark that refuses nothing.
      failSnapshot = false
      limitTeamCost(store, 9_000_000, { revision: 2 })
      expect(await start()).toMatchObject({ counted: true })
      expect(announcements).toEqual([])

      // Lowering the limit to the marked one puts that mark back in effect, and nobody has been told yet,
      // so the announcement it owes goes out with the refusal.
      limitTeamCost(store, 5_000_000, { revision: 3 })
      expect(await start()).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ eventType: 'agent-run.cost-limit-reached', metadata: { issueId: 'task-1' } })
    })
  })

  test('keeps a start whose reads used up the deadline within one total budget for its writes (ADR 0149)', async () => {
    const { store, earlier } = await configureSpentWorkItem(0, 'started')
    serveUsagePages([{ run: earlier, pageCosts: [5_000_000] }])
    setTestAppDependencies({ transactions })
    limitTeamCost(store, 5_000_000)
    const settings = await store.getSettings(workspaceId, 'core-team')
    const readProgress = store.getWorkItemCostReadProgress.bind(store)
    /**
     * Answers the saved progress just before the check's deadline, like a read of a Work Item with many
     * runs that spends almost the whole deadline.
     *
     * @param args - Scope of the read and the check's deadline.
     * @returns The saved progress, after the delay.
     */
    store.getWorkItemCostReadProgress = async (...args: Parameters<typeof readProgress>) => {
      await new Promise((resolve) => setTimeout(resolve, 350))
      return await readProgress(...args)
    }
    let saves = 0
    let marks = 0
    /**
     * Never answers, like a conditional update the table left in flight.
     *
     * @returns Never; the promise stays pending.
     */
    store.saveWorkItemCostReadProgress = async () => {
      saves += 1
      return await new Promise<never>(() => undefined)
    }
    /**
     * Never answers either, so the check sends both of its writes and waits for each.
     *
     * @returns Never; the promise stays pending.
     */
    store.markWorkItemCostLimitReached = async () => {
      marks += 1
      return await new Promise<never>(() => undefined)
    }
    const askedAt = Date.now()
    const refusal = await runWithTestAppDependencies(() => enforceWorkItemAgentCostLimit(
      workspaceId, 'core-team',
      { workItemId: 'task-1', generation: workItemGeneration, projectId: 'refero', assigneeUserId: 'demo@example.com' },
      settings, new Date(), 400, 400,
    )).catch((error: unknown) => error)
    const elapsedMs = Date.now() - askedAt
    expect(refusal).toMatchObject({ reason: 'cost_limit_exceeded', status: 409 })
    expect(saves).toBe(1)
    expect(marks).toBe(1)
    // The progress save was waited for, so the budget does not cut a write short while it lasts.
    expect(elapsedMs).toBeGreaterThanOrEqual(700)
    // The mark was waited for only within what the budget had left, instead of its own full wait after
    // the save had spent the rest: two full waits past the deadline would answer at 1,160 ms.
    expect(elapsedMs).toBeLessThan(950)
  })
})

describe('Work Item AI cost limit routes (ADR 0149)', () => {
  const url = 'http://localhost/api/teams/core-team/work-items/task-1/agent-cost-limit'
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }

  /**
   * Configures the Work Item with an earlier run that spent the given cost, under a Team limit.
   *
   * @param spentMicroUsd - Estimated cost of the earlier run.
   * @param teamLimitMicroUsd - Team limit, or undefined for none.
   * @param workspaceRole - Workspace role of the caller; a member when omitted.
   * @returns The store, the earlier run, and the fake directory options.
   */
  async function configureLimitedWorkItem(
    spentMicroUsd: number,
    teamLimitMicroUsd: number | undefined,
    workspaceRole?: 'member' | 'admin' | 'guest',
  ) {
    const { store, projectOptions } = configureUnstartedAssignedWorkItem(workspaceRole === undefined ? {} : { workspaceRole })
    const usage = new InMemoryAgentRunUsageStore()
    setTestAppDependencies({ agentRunUsage: usage })
    const started = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId: 'task-1',
      // The run records the generation the fake Project clients return, so the view counts it as this
      // Work Item's own (ADR 0149).
      workItemGeneration,
      assigneeUserId: 'demo@example.com',
      start: readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-1',
      }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: new Date(Date.now() - 3_600_000),
    })
    const earlier = finishAgentRun(started, 'paused', 'agent', new Date(Date.now() - 1_800_000))
    store.seed(earlier)
    await usage.recordBatch(workspaceId, earlier.assigneeUserId, 'spent', [createUsageBucket(earlier, spentMicroUsd)])
    limitTeamCost(store, teamLimitMicroUsd)
    return { store, earlier, projectOptions }
  }

  /**
   * Saves the Work Item's own limit through the Web route, for the Work Item the fake Project clients
   * return unless the body names another creation.
   *
   * @param body - Request body.
   * @param key - Idempotency key.
   * @returns The response.
   */
  function save(body: Record<string, unknown>, key: string) {
    return app.request(url, { method: 'PUT', headers: { ...headers, 'Idempotency-Key': key }, body: JSON.stringify({ expectedWorkItemGeneration: workItemGeneration, ...body }) })
  }

  /**
   * Reads the Work Items the agent context reports as cost-limited.
   *
   * @returns Their IDs.
   */
  async function costLimitedWorkItemIds() {
    const service = createCanonicalPublicAgentRunService()
    return (await runWithTestAppDependencies(() => service.getContext(credential, 'core-team'))).costLimitedWorkItemIds
  }

  test('shows a viewer only whether the limit was reached, and a manager the amounts', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(5_000_000, 5_000_000)
    await store.markWorkItemCostLimitReached(
      workspaceId, 'core-team', 'task-1', workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
    )
    // The fake reads Project accesses on every call, so the caller's role can change between requests.
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'viewer' }]
    const viewed = await app.request(url, { headers })
    expect(viewed.status).toBe(200)
    const viewerBody: unknown = await viewed.json()
    expect(viewerBody).toEqual({ workItemId: 'task-1', workItemGeneration, revision: 0, limited: true, hasLimit: true, canManage: false })

    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const managed = await app.request(url, { headers })
    expect(await managed.json()).toEqual({
      workItemId: 'task-1', workItemGeneration, revision: 0, limited: true, hasLimit: true, canManage: true,
      amounts: { teamLimitMicroUsd: 5_000_000, effectiveLimitMicroUsd: 5_000_000, spentMicroUsd: 5_000_000, spentIsLowerBound: false },
    })

    // A member who cannot view the Work Item's Project learns nothing, not even that it exists.
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    projectOptions.projectAccesses = [{ projectId: 'secret', role: 'manager' }]
    expect((await app.request(url, { headers })).status).toBe(404)
    expect((await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'hidden')).status).toBe(404)
  })

  test('shows a Workspace guest who views the Work Item whether the limit was reached, like its Run history, and never lets them change it', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(5_000_000, 5_000_000, 'guest')
    await store.markWorkItemCostLimitReached(
      workspaceId, 'core-team', 'task-1', workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
    )
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'viewer' }]

    const runs = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs', { headers })
    expect(runs.status).toBe(200)
    const viewed = await app.request(url, { headers })
    expect(viewed.status).toBe(200)
    expect(await viewed.json()).toEqual({ workItemId: 'task-1', workItemGeneration, revision: 0, limited: true, hasLimit: true, canManage: false })

    const refused = await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'guest')
    expect(refused.status).toBe(403)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).not.toHaveProperty('limitMicroUsd')
  })

  test('marks the Work Item at once when a manager lowers its limit to the cost already spent', async () => {
    await withAuditTable(async () => {
      const { store, projectOptions } = await configureLimitedWorkItem(4_000_000, 5_000_000)
      setTestAppDependencies({
        transactions: {
          /**
           * Returns a receipt write for the transaction.
           *
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite() {
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
      expect(await (await app.request(url, { headers })).json()).toMatchObject({ limited: false })
      expect(await costLimitedWorkItemIds()).toEqual([])

      const lowered = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lower')
      expect(lowered.status).toBe(200)
      expect(await lowered.json()).toMatchObject({
        limited: true,
        amounts: { workItemLimitMicroUsd: 3_000_000, effectiveLimitMicroUsd: 3_000_000, spentMicroUsd: 4_000_000, spentIsLowerBound: false },
      })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ reachedLimitMicroUsd: 3_000_000 })
      expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
    })
  })

  test('shows a Work Item created under a marked, deleted ID as unlimited, and marks it with its own generation when a manager lowers the limit', async () => {
    await withAuditTable(async () => {
      const { store, projectOptions } = await configureLimitedWorkItem(4_000_000, 5_000_000)
      setTestAppDependencies({
        transactions: {
          /**
           * Returns a receipt write for the transaction.
           *
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite() {
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      // The mark was placed on the Work Item that held this ID before it was deleted, at a limit this
      // Work Item never reached, so only its generation keeps it out of the display and the list.
      await store.markWorkItemCostLimitReached(
        workspaceId, 'core-team', 'task-1', predecessorWorkItemGeneration, undefined, 'refero', 9_000_000, new Date(),
      )
      const announcements = captureCostLimitAnnouncements(store)
      projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]

      // The amount shown counts only this Work Item's own runs, and the predecessor's mark never shows it
      // as limited, however high that mark's limit was.
      expect(await (await app.request(url, { headers })).json()).toMatchObject({
        limited: false,
        amounts: { effectiveLimitMicroUsd: 5_000_000, spentMicroUsd: 4_000_000, spentIsLowerBound: false },
      })
      expect(await costLimitedWorkItemIds()).toEqual([])

      // The save's own check marks this Work Item under its generation, which replaces the predecessor's
      // mark instead of moving it up, and announces it like any other new mark.
      const lowered = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lower-after-recreate')
      expect(lowered.status).toBe(200)
      expect(await lowered.json()).toMatchObject({ limited: true, amounts: { workItemLimitMicroUsd: 3_000_000 } })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ reachedLimitMicroUsd: 3_000_000, workItemGeneration, limitMicroUsd: 3_000_000 })
      expect(announcements).toHaveLength(1)
      expect(announcements[0]).toMatchObject({ eventType: 'agent-run.cost-limit-reached', metadata: { issueId: 'task-1' } })
      expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
    })
  })

  test('saves a lowered limit while the cost is still being counted, without a mark or an announcement', async () => {
    await withAuditTable(async () => {
      const { store, earlier, projectOptions } = await configureLimitedWorkItem(0, 50_000_000)
      setTestAppDependencies({
        transactions: {
          /**
           * Returns a receipt write for the transaction.
           *
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite() {
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      // The check after the save and the amount shown each read one page budget, both under the new limit;
      // the amount shown reads on after the last row the check read.
      const budget = WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES + 1
      serveUsagePages([{ run: earlier, pageCosts: Array.from({ length: 2 * budget + 5 }, () => 1_000_000) }])
      const announcements = captureCostLimitAnnouncements(store)
      projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]

      const lowered = await save({ expectedRevision: 0, limitMicroUsd: 45_000_000 }, 'lower-while-counting')
      expect(lowered.status).toBe(200)
      expect(await lowered.json()).toMatchObject({
        revision: 1,
        limited: false,
        amounts: { effectiveLimitMicroUsd: 45_000_000, spentMicroUsd: 2 * budget * 1_000_000, spentIsLowerBound: true },
      })
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).not.toHaveProperty('reachedLimitMicroUsd')
      expect(announcements).toEqual([])
      expect(await costLimitedWorkItemIds()).toEqual([])
    })
  })

  test('lets a manager raise the limit so the Work Item starts again, replays a retry, and returns it to the Team limit', async () => {
    await withAuditTable(async () => {
      const { store, projectOptions } = await configureLimitedWorkItem(5_000_000, 5_000_000)
      setTestAppDependencies({
        transactions: {
          /**
           * Returns a receipt write for the transaction.
           *
           * @returns The receipt write.
           */
          async prepareIdempotencyCompletionTransactWrite() {
            return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
          },
        },
      })
      await store.markWorkItemCostLimitReached(
        workspaceId, 'core-team', 'task-1', workItemGeneration, undefined, 'refero', 5_000_000, new Date(),
      )
      expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
      projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
      const saves: AgentRunTransactItem[][] = []
      const saveLimit = store.saveWorkItemCostLimit.bind(store)
      store.saveWorkItemCostLimit = async (directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems) => {
        saves.push([...extraItems])
        return saveLimit(directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems)
      }

      const raised = await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'raise')
      expect(raised.status).toBe(200)
      expect(await raised.json()).toEqual({
        workItemId: 'task-1', workItemGeneration, revision: 1, limited: false, hasLimit: true, canManage: true,
        amounts: {
          teamLimitMicroUsd: 5_000_000, workItemLimitMicroUsd: 6_000_000, effectiveLimitMicroUsd: 6_000_000, spentMicroUsd: 5_000_000, spentIsLowerBound: false,
        },
      })
      // The mark stays; it no longer applies because the effective limit is above it.
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1'))
        .toMatchObject({ revision: 1, limitMicroUsd: 6_000_000, reachedLimitMicroUsd: 5_000_000, updatedBy: 'demo@example.com' })
      expect(await costLimitedWorkItemIds()).toEqual([])
      const event = saves[0]?.find((item) => isRecord(item.Put) && isRecord(item.Put.Item) && item.Put.Item.eventType === 'work-item-cost-limit.updated')
      expect(event?.Put?.Item).toMatchObject({
        entityType: 'work-item-cost-limit',
        changes: [{ field: 'limitMicroUsd', before: null, after: 6_000_000 }],
        metadata: { teamId: 'core-team', issueId: 'task-1', projectId: 'refero', beforeRevision: 0 },
      })
      // The save commits only while the Work Item stays in the Project the manager was authorized for,
      // and is still the creation they read (ADR 0149).
      expect(saves[0]?.some((item) => isRecord(item.ConditionCheck) &&
        item.ConditionCheck.ConditionExpression ===
          'attribute_exists(issueId) AND assignedProjectId = :assignedProjectId AND createdAt = :expectedCreatedAt AND attribute_not_exists(#key)')).toBe(true)

      // A retry with the same key replays the save; the same key with another change, or a stale revision, conflicts.
      const replayed = await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'raise')
      expect(replayed.status).toBe(200)
      expect(await replayed.json()).toMatchObject({ revision: 1 })
      const reused = await save({ expectedRevision: 0, limitMicroUsd: 7_000_000 }, 'raise')
      expect(reused.status).toBe(409)
      const stale = await save({ expectedRevision: 0, limitMicroUsd: 7_000_000 }, 'stale')
      expect(stale.status).toBe(409)
      expect(await stale.json()).toMatchObject({ code: 'conflict' })

      // The raised limit lets an agent start on the Work Item again.
      const started = await runWithTestAppDependencies(() => createCanonicalPublicAgentRunService().start(
        credential, 'core-team', 'task-1',
        readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop-2' }),
        { requestId: 'after-raise', idempotencyKey: 'after-raise' },
        { credentialId: 'agent-key', idempotencyKey: 'after-raise', requestFingerprint: 'fp', reservationId: 'reservation' },
      ))
      expect(started.run).toMatchObject({ state: 'active' })

      // Removing the Work Item's limit returns it to the Team limit, under which the mark applies again.
      const removed = await save({ expectedRevision: 1, limitMicroUsd: null }, 'remove')
      expect(removed.status).toBe(200)
      expect(await removed.json()).toEqual({
        workItemId: 'task-1', workItemGeneration, revision: 2, limited: true, hasLimit: true, canManage: true,
        amounts: { teamLimitMicroUsd: 5_000_000, effectiveLimitMicroUsd: 5_000_000, spentMicroUsd: 5_000_000, spentIsLowerBound: false },
      })
      expect(await costLimitedWorkItemIds()).toEqual(['task-1'])
    })
  })

  test('refuses a change from a manager of another Project and a limit the Team would not apply', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    // The caller manages Secret but only works in Refero, where the Work Item is.
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'member' }, { projectId: 'secret', role: 'manager' }]
    expect(await (await app.request(url, { headers })).json())
      .toEqual({ workItemId: 'task-1', workItemGeneration, revision: 0, limited: false, hasLimit: true, canManage: false })
    const refused = await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'other-project')
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'WorkItemAgentCostLimitForbidden' })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // Without a Team limit a Work Item limit would never apply, so it is refused; removing one is allowed.
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }, { projectId: 'secret', role: 'manager' }]
    limitTeamCost(store, undefined)
    expect(await (await app.request(url, { headers })).json())
      .toEqual({ workItemId: 'task-1', workItemGeneration, revision: 0, limited: false, hasLimit: false, canManage: true, amounts: {} })
    const unlimited = await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'no-team-limit')
    expect(unlimited.status).toBe(409)
    expect((await save({ expectedRevision: 0, limitMicroUsd: null }, 'clear')).status).toBe(200)

    // A body the route does not understand is refused after the caller is authorized.
    const invalid = await save({ expectedRevision: 1, limitMicroUsd: 0 }, 'invalid')
    expect(invalid.status).toBe(400)
  })

  test('commits a saved limit only against the Team limit and the Work Item creation it was read with', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const saves: AgentRunTransactItem[][] = []
    /** Runs between the read of the Team settings and the commit of the save, as another request would. */
    let duringSave: (() => void) | undefined
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems) => {
      saves.push([...extraItems])
      duringSave?.()
      return saveLimit(directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems)
    }

    // Setting a limit fences the Work Item's Project and creation generation, so a Work Item deleted and
    // created again in the same Project does not receive it, and the Team limit it adjusts.
    const set = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'fenced')
    expect(set.status).toBe(200)
    expect(saves[0]?.find((item) => item.ConditionCheck?.Key?.issueId === 'task-1')?.ConditionCheck).toMatchObject({
      ConditionExpression:
        'attribute_exists(issueId) AND assignedProjectId = :assignedProjectId AND createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
      ExpressionAttributeValues: { ':assignedProjectId': 'refero', ':expectedCreatedAt': workItemCreatedAt },
    })
    expect(saves[0]?.find((item) => item.ConditionCheck?.Key?.recordKey === 'agent-settings')?.ConditionCheck)
      .toMatchObject({ ExpressionAttributeValues: { ':revision': 1 } })

    // Removing the Work Item's own limit does not depend on the Team limit, so it is not fenced on it.
    const removed = await save({ expectedRevision: 1, limitMicroUsd: null }, 'unfenced')
    expect(removed.status).toBe(200)
    expect(saves[1]?.some((item) => item.ConditionCheck?.Key?.recordKey === 'agent-settings')).toBe(false)

    // A Team limit removed after the read would leave a Work Item limit and a receipt that can never
    // apply, so the save is refused and the row keeps the limit it had.
    duringSave = () => limitTeamCost(store, undefined, { revision: 2 })
    const refused = await save({ expectedRevision: 2, limitMicroUsd: 3_000_000 }, 'team-limit-removed')
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: 'conflict' })
    const row = await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')
    expect(row).toMatchObject({ revision: 2 })
    expect(row).not.toHaveProperty('limitMicroUsd')
  })

  test('commits a saved limit only while the Work Item\'s Team and Project are still active', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const saves: AgentRunTransactItem[][] = []
    /** Cancels the save, as DynamoDB does when the Project's archive condition no longer holds. */
    let cancelArchivedProject = false
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems) => {
      saves.push([...extraItems])
      if (cancelArchivedProject && extraItems.some((item) => item.ConditionCheck?.Key?.entryKey === 'PROJECT#refero')) {
        throw new AgentRunError(
          'conflict',
          'Your access to this Work Item, the Work Item itself, or the Team AI cost limit changed during the save. Reload it and try again.',
        )
      }
      return saveLimit(directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems)
    }

    const set = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'active-scope')
    expect(set.status).toBe(200)
    // Each row is named with its own key and asserted to carry no `archivedAt`, so archiving the Team or
    // the Project cancels the save and a Work Item write elsewhere in the Workspace does not. The whole
    // condition of each check is compared, since a check on the same key without the archive condition
    // would let an archived Team or Project through. The Team row is named exactly once, as DynamoDB
    // rejects a transaction that names one row twice.
    expect((saves[0] ?? []).filter((item) => item.ConditionCheck?.TableName === 'DirectoryTable')).toEqual([
      {
        ConditionCheck: {
          TableName: 'DirectoryTable',
          Key: { directoryId: workspaceId, entryKey: 'TEAM#core-team' },
          ConditionExpression: '#entryType = :entryType AND #teamId = :teamId AND attribute_not_exists(#archivedAt)',
          ExpressionAttributeNames: { '#archivedAt': 'archivedAt', '#entryType': 'entryType', '#teamId': 'teamId' },
          ExpressionAttributeValues: { ':entryType': 'team', ':teamId': 'core-team' },
        },
      },
      {
        ConditionCheck: {
          TableName: 'DirectoryTable',
          Key: { directoryId: workspaceId, entryKey: 'PROJECT#refero' },
          ConditionExpression:
            '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND attribute_not_exists(#archivedAt)',
          ExpressionAttributeNames: {
            '#archivedAt': 'archivedAt', '#entryType': 'entryType', '#projectId': 'projectId', '#teamId': 'teamId',
          },
          ExpressionAttributeValues: { ':entryType': 'project', ':projectId': 'refero', ':teamId': 'core-team' },
        },
      },
    ])

    // An archive that commits after the checks were built cancels the save's transaction on that
    // Project's check, which answers like any other guard of the save that no longer holds.
    cancelArchivedProject = true
    const cancelled = await save({ expectedRevision: 1, limitMicroUsd: 2_500_000 }, 'archived-at-commit')
    expect(cancelled.status).toBe(409)
    expect(await cancelled.json()).toMatchObject({ code: 'conflict' })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ limitMicroUsd: 3_000_000 })
    cancelArchivedProject = false

    // The reads that authorize the save read the directory with eventual consistency, so an archive that
    // committed just before them can still look active to them. The checks come from a strongly
    // consistent read of the same rows, which sees it and answers like a Project the caller cannot reach.
    const directory = getTestAppDependencies().workspace.projectDirectory
    const createChecks = directory.createActiveReferenceConditionChecks?.bind(directory)
    directory.createActiveReferenceConditionChecks = async (workspace, teamId, projectId) => {
      if (projectId !== undefined) throw new ProjectDataError(404, 'ProjectNotFound', 'The Project was not found.')
      if (!createChecks) throw new Error('The directory has no active reference checks.')
      return createChecks(workspace, teamId, projectId)
    }
    const archived = await save({ expectedRevision: 1, limitMicroUsd: 2_000_000 }, 'archived-project')
    expect(archived.status).toBe(404)
    // The Web tells this refusal from a Work Item it may no longer see by the code, so it is answered
    // with the archived reference's own code instead of the generic one the shared mapper gives a 404.
    expect(await archived.json()).toMatchObject({ code: 'ProjectNotFound' })
    // The save was never sent this time, unlike the one the Project's check cancelled at commit.
    expect(saves).toHaveLength(2)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ limitMicroUsd: 3_000_000 })

    // A read of those rows that timed out settles nothing, so it is answered as retryable rather than
    // with the 502 the shared mapper gives a directory error without an HTTP status of its own.
    directory.createActiveReferenceConditionChecks = async () => {
      throw new ProjectDataError(502, 'TimeoutError', 'The request timed out.')
    }
    const timedOut = await save({ expectedRevision: 1, limitMicroUsd: 2_000_000 }, 'timed-out-scope-read')
    expect(timedOut.status).toBe(503)
    expect(await timedOut.json()).toMatchObject({ code: 'temporarily_unavailable' })
    expect(saves).toHaveLength(2)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ limitMicroUsd: 3_000_000 })
  })

  test('commits a saved limit against the Team alone for a Work Item without a Project', async () => {
    // A Work Item in no Project is authorized against its Team, which only a Workspace administrator or
    // a Team manager reaches, so only the Team row is left to check.
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000, 'admin')
    projectOptions.unassignedIssue = true
    const saves: AgentRunTransactItem[][] = []
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems) => {
      saves.push([...extraItems])
      return saveLimit(directoryId, teamId, workItemId, update, actor, now, mutationKey, extraItems)
    }

    const set = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'team-only-scope')
    expect(set.status).toBe(200)
    // The Team row carries the same archive condition as it does for a Work Item in a Project, and no
    // Project row is checked.
    expect((saves[0] ?? []).filter((item) => item.ConditionCheck?.TableName === 'DirectoryTable')).toEqual([{
      ConditionCheck: {
        TableName: 'DirectoryTable',
        Key: { directoryId: workspaceId, entryKey: 'TEAM#core-team' },
        ConditionExpression: '#entryType = :entryType AND #teamId = :teamId AND attribute_not_exists(#archivedAt)',
        ExpressionAttributeNames: { '#archivedAt': 'archivedAt', '#entryType': 'entryType', '#teamId': 'teamId' },
        ExpressionAttributeValues: { ':entryType': 'team', ':teamId': 'core-team' },
      },
    }])
  })

  test('offers an Enterprise Project manager the change only while their roles also write Work Items, as the save requires', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.teamProjects = [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'other-project', name: 'Other', tone: 'blue' },
    ]
    const at = '2026-12-01T00:00:00.000Z'
    const referoScope: EnterpriseRoleAssignment['scope'] = { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' }
    const identity = new InMemoryEnterpriseIdentityClient()
    const readSnapshot = identity.getSnapshot.bind(identity)
    const assignments: EnterpriseRoleAssignment[] = [{
      workspaceId, assignmentId: 'steward', principalKind: 'member', principalId: 'demo@example.com',
      roleId: 'custom:project-steward', scope: referoScope, source: 'direct',
    }]
    identity.getSnapshot = async (requestedWorkspaceId) => ({
      ...await readSnapshot(requestedWorkspaceId),
      customRoles: [
        {
          workspaceId, roleId: 'custom:project-steward', name: 'Project steward',
          permissions: ['projects.read', 'projects.manage', 'work-items.read'],
          guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
        },
        {
          workspaceId, roleId: 'custom:work-item-writer', name: 'Work Item writer', permissions: ['work-items.read', 'work-items.write'],
          guestAssignable: false, revision: 1, createdAt: at, updatedAt: at,
        },
      ],
      roleAssignments: [...assignments],
    })
    setTestAppDependencies({ enterpriseIdentity: identity })

    // Managing the Project shows the amounts, but the save also needs `work-items.write`, which this role lacks.
    const managed = await app.request(url, { headers })
    expect(managed.status).toBe(200)
    expect(await managed.json()).toMatchObject({ canManage: false, amounts: { effectiveLimitMicroUsd: 5_000_000, spentMicroUsd: 1_000_000 } })
    expect((await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'steward')).status).toBe(403)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()

    // Writing another Project's Work Items in the same Team does not let the save through either: the
    // save then reaches the Work Item only through that other Project, so the Work Item is not found.
    assignments.push({
      workspaceId, assignmentId: 'writer-elsewhere', principalKind: 'member', principalId: 'demo@example.com',
      roleId: 'custom:work-item-writer', scope: { ...referoScope, targetId: 'other-project' }, source: 'direct',
    })
    expect(await (await app.request(url, { headers })).json()).toMatchObject({ canManage: false })
    expect((await save({ expectedRevision: 0, limitMicroUsd: 6_000_000 }, 'steward-elsewhere')).status).toBe(404)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    assignments.pop()

    // A second role that writes the Project's Work Items completes what the save requires.
    assignments.push({
      workspaceId, assignmentId: 'writer', principalKind: 'member', principalId: 'demo@example.com',
      roleId: 'custom:work-item-writer', scope: referoScope, source: 'direct',
    })
    expect(await (await app.request(url, { headers })).json()).toMatchObject({ canManage: true })
  })

  test('replays a committed save with the same key after the Team limit was removed', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]

    const saved = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'retried')
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ revision: 1, hasLimit: true })

    // The Team limit is removed before the retry arrives. A Work Item limit the Team would not apply is
    // refused, but this key already committed its save, so the retry replays it instead (ADR 0149).
    limitTeamCost(store, undefined, { revision: 2 })
    const replayed = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'retried')
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toMatchObject({ workItemId: 'task-1', workItemGeneration, revision: 1, hasLimit: false, limited: false })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: 1, limitMicroUsd: 3_000_000 })

    // A save that has not committed is still refused while the Team sets no limit, and the same key with
    // another change stays a conflict.
    expect((await save({ expectedRevision: 1, limitMicroUsd: 3_000_000 }, 'fresh')).status).toBe(409)
    expect((await save({ expectedRevision: 0, limitMicroUsd: 4_000_000 }, 'retried')).status).toBe(409)

    // The same key with another change is refused even when it carries the row's current revision, so the
    // revision CAS would pass and only the receipt, written with `attribute_not_exists`, stops the commit.
    const reused = await save({ expectedRevision: 1, limitMicroUsd: 4_000_000 }, 'retried')
    expect(reused.status).toBe(409)
    expect(await reused.json()).toMatchObject({ code: 'conflict', message: expect.stringContaining('Idempotency-Key') })
    // Nothing was written: the row still carries what the first send committed, at the same revision.
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: 1, limitMicroUsd: 3_000_000 })
  })

  test('replays a save whose first send commits while the retry runs, just before the Team limit is removed', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const change = { expectedRevision: 0, limitMicroUsd: 3_000_000 }

    // The retry reads the Team settings. By the time it does, the first send, still running when the retry
    // arrived, has committed, and another manager has removed the Team limit since.
    const getSettings = store.getSettings.bind(store)
    let retryReads = 0
    store.getSettings = async (...args: Parameters<typeof getSettings>) => {
      retryReads += 1
      if (retryReads === 1) {
        // The first send reads the settings through the replaced method too, with the Team limit still set.
        expect((await save(change, 'still-running')).status).toBe(200)
        limitTeamCost(store, undefined, { revision: 2 })
      }
      return getSettings(...args)
    }
    const replayed = await save(change, 'still-running')
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toMatchObject({ workItemId: 'task-1', workItemGeneration, revision: 1, hasLimit: false })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: 1, limitMicroUsd: 3_000_000 })

    // The same change under a key that committed nothing is still refused.
    expect((await save(change, 'never-saved')).status).toBe(409)
  })

  test('refuses a limit typed for a Work Item that was deleted and created again under the same ID', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    let saves = 0
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (...args: Parameters<typeof saveLimit>) => {
      saves += 1
      return saveLimit(...args)
    }
    expect(await (await app.request(url, { headers })).json()).toMatchObject({ workItemGeneration, revision: 0 })
    expect((await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'before-recreate')).status).toBe(200)
    expect(saves).toBe(1)

    // The successor was created in the same millisecond, in the same Project, and the limit's revision
    // stays, so only its key shows that the form was opened on another Work Item.
    projectOptions.detailKeys = { 'task-1': 'CORE-2' }
    const successor = { createdAt: workItemCreatedAt, key: 'CORE-2' }
    const stale = await save({ expectedRevision: 1, limitMicroUsd: 4_000_000 }, 'after-recreate')
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'conflict', message: expect.stringContaining('created again') })
    // A removal is refused too, and so is the key of the committed save when it carries another change.
    expect((await save({ expectedRevision: 1, limitMicroUsd: null }, 'remove-after-recreate')).status).toBe(409)
    const changed = await save({ expectedRevision: 0, limitMicroUsd: 4_000_000 }, 'before-recreate')
    expect(changed.status).toBe(409)
    expect(await changed.json()).toMatchObject({ message: expect.stringContaining('created again') })
    expect(saves).toBe(1)
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: 1, limitMicroUsd: 3_000_000 })

    // After a reload the manager saves for the Work Item they now see. The key of the save made for its
    // predecessor does not stand for the same change to it.
    expect(await (await app.request(url, { headers })).json()).toMatchObject({ workItemGeneration: successor, revision: 1 })
    const reused = await save({ expectedRevision: 0, expectedWorkItemGeneration: successor, limitMicroUsd: 3_000_000 }, 'before-recreate')
    expect(reused.status).toBe(409)
    expect(await reused.json()).toMatchObject({ message: expect.stringContaining('Idempotency-Key') })
    const saved = await save({ expectedRevision: 1, expectedWorkItemGeneration: successor, limitMicroUsd: 4_000_000 }, 'reloaded')
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ workItemGeneration: successor, revision: 2, amounts: { workItemLimitMicroUsd: 4_000_000 } })
  })

  test('answers a retry with what its save committed before the Work Item was created again, and writes nothing', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const change = { expectedRevision: 0, limitMicroUsd: 3_000_000 }
    expect((await save(change, 'lost-answer')).status).toBe(200)

    // The answer is lost, the Work Item is created again under the same ID, and its limit is changed there.
    projectOptions.detailKeys = { 'task-1': 'CORE-2' }
    const successor = { createdAt: workItemCreatedAt, key: 'CORE-2' }
    expect((await save({ expectedRevision: 1, expectedWorkItemGeneration: successor, limitMicroUsd: 4_000_000 }, 'successor')).status).toBe(200)
    await store.markWorkItemCostLimitReached(
      workspaceId, 'core-team', 'task-1', successor, undefined, 'refero', 4_000_000, new Date(),
    )
    const row = await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')
    const progress = await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')
    const writes: string[] = []
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (...args: Parameters<typeof saveLimit>) => {
      writes.push('limit')
      return saveLimit(...args)
    }
    const saveProgress = store.saveWorkItemCostReadProgress.bind(store)
    store.saveWorkItemCostReadProgress = async (...args: Parameters<typeof saveProgress>) => {
      writes.push('progress')
      return saveProgress(...args)
    }
    const mark = store.markWorkItemCostLimitReached.bind(store)
    store.markWorkItemCostLimitReached = async (...args: Parameters<typeof mark>) => {
      writes.push('mark')
      return mark(...args)
    }

    // The answer confirms the save alone: neither the successor's limit nor either Work Item's mark or cost.
    const replayed = await save(change, 'lost-answer')
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toEqual({
      workItemReplaced: true,
      workItemId: 'task-1',
      workItemGeneration,
      revision: 1,
      limitMicroUsd: 3_000_000,
    })
    // The same change under a key that committed nothing was never saved.
    expect((await save(change, 'never-saved')).status).toBe(409)
    expect(writes).toEqual([])
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toEqual(row)
    expect(await store.getWorkItemCostReadProgress(workspaceId, 'core-team', 'task-1')).toEqual(progress)
  })

  test('answers a retry with its own save when the Work Item is created again and saved to while the retry runs', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    expect((await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lost-answer')).status).toBe(200)
    expect((await save({ expectedRevision: 1, limitMicroUsd: null }, 'lost-removal')).status).toBe(200)

    // While the Work Item is still the one the save was made for, a replay shows the row as it is now.
    const current = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lost-answer')
    expect(current.status).toBe(200)
    const currentBody: unknown = await current.json()
    expect(currentBody).toMatchObject({ workItemGeneration, revision: 2, amounts: { effectiveLimitMicroUsd: 5_000_000 } })
    expect(currentBody).not.toHaveProperty('workItemReplaced')

    // The retry has read the first Work Item when its successor takes the ID and saves its own limit.
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    const successor = { createdAt: workItemCreatedAt, key: 'CORE-2' }
    let retries = 0
    store.saveWorkItemCostLimit = async (...args: Parameters<typeof saveLimit>) => {
      retries += 1
      if (retries === 1) {
        projectOptions.detailKeys = { 'task-1': 'CORE-2' }
        await saveLimit(
          workspaceId, 'core-team', 'task-1',
          { expectedRevision: 2, expectedWorkItemGeneration: successor, limitMicroUsd: 4_000_000 },
          'other@example.com', new Date(), 'successor-save', [],
        )
      }
      return saveLimit(...args)
    }
    const replayed = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lost-answer')
    expect(retries).toBe(1)
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toEqual({
      workItemReplaced: true, workItemId: 'task-1', workItemGeneration, revision: 1, limitMicroUsd: 3_000_000,
    })
    // A removal is confirmed as one, not as a missing limit.
    const removal = await save({ expectedRevision: 1, limitMicroUsd: null }, 'lost-removal')
    expect(await removal.json()).toEqual({
      workItemReplaced: true, workItemId: 'task-1', workItemGeneration, revision: 2, limitMicroUsd: null,
    })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: 3, limitMicroUsd: 4_000_000 })
  })

  test('answers a retry with its own save when the Work Item is deleted without a successor while the retry runs', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    expect((await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lost-answer')).status).toBe(200)
    expect((await save({ expectedRevision: 1, limitMicroUsd: 4_000_000 }, 'later-save')).status).toBe(200)

    // The Work Item is deleted once the retry has reached its save, so the read after it fails.
    let failure = new ProjectDataError(404, 'TeamIssueNotFound', 'Issue was not found.')
    let saved = false
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (...args: Parameters<typeof saveLimit>) => {
      saved = true
      return saveLimit(...args)
    }
    const base = getTestAppDependencies().workItems.teamIssues
    setTestAppDependencies({
      teamIssues: createTeamIssuesFake({
        ...base,
        /**
         * Reads the Work Item until the save, and fails after it.
         *
         * @param args - Work Item and read options.
         * @returns The Work Item's detail.
         */
        async getTeamIssueDetail(...args) {
          if (saved) throw failure
          return base.getTeamIssueDetail(...args)
        },
      }),
    })
    const replayed = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lost-answer')
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toEqual({
      workItemReplaced: true, workItemId: 'task-1', workItemGeneration, revision: 1, limitMicroUsd: 3_000_000,
    })

    // Only the missing Work Item is read as deleted. A read that failed otherwise tells nothing about the
    // save, which has committed, so no failure of it answers as a refusal.
    for (const [status, code] of [[400, 'ProvisionedThroughputExceededException'], [502, 'DynamoDbUnavailable'], [404, 'TeamNotFound']] as const) {
      saved = false
      failure = new ProjectDataError(status, code, 'The read failed.')
      const unconfirmed = await save({ expectedRevision: 0, limitMicroUsd: 3_000_000 }, 'lost-answer')
      expect(unconfirmed.status).toBe(503)
      expect(await unconfirmed.json()).toMatchObject({ code: 'temporarily_unavailable' })
    }
  })

  test('answers a committed save whose Work Item could not be read again as unavailable, and replays it for the same key', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    let throttled = false
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    store.saveWorkItemCostLimit = async (...args: Parameters<typeof saveLimit>) => {
      const row = await saveLimit(...args)
      throttled = true
      return row
    }
    const base = getTestAppDependencies().workItems.teamIssues
    setTestAppDependencies({
      teamIssues: createTeamIssuesFake({
        ...base,
        /**
         * Reads the Work Item, and fails every read after a save the way a throttled DynamoDB read does.
         *
         * @param args - Work Item and read options.
         * @returns The Work Item's detail.
         */
        async getTeamIssueDetail(...args) {
          if (throttled) throw new ProjectDataError(400, 'ProvisionedThroughputExceededException', 'Rate exceeded.')
          return base.getTeamIssueDetail(...args)
        },
      }),
    })
    const body = { expectedRevision: 0, limitMicroUsd: 3_000_000 }
    const unconfirmed = await save(body, 'throttled')
    expect(unconfirmed.status).toBe(503)
    expect(await unconfirmed.json()).toMatchObject({ code: 'temporarily_unavailable' })
    const committed = await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')
    expect(committed).toMatchObject({ revision: 1, limitMicroUsd: 3_000_000 })

    throttled = false
    store.saveWorkItemCostLimit = saveLimit
    const replayed = await save(body, 'throttled')
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toMatchObject({ workItemId: 'task-1', revision: 1, amounts: { workItemLimitMicroUsd: 3_000_000 } })
    expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toEqual(committed)
  })

  test('answers a save alone when its Work Item is deleted right after the commit, and without amounts when it moves away', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    let deleted = false
    const base = getTestAppDependencies().workItems.teamIssues
    setTestAppDependencies({
      teamIssues: createTeamIssuesFake({
        ...base,
        /**
         * Reads the Work Item until it is deleted.
         *
         * @param args - Work Item and read options.
         * @returns The Work Item's detail.
         */
        async getTeamIssueDetail(...args) {
          if (deleted) throw new ProjectDataError(404, 'TeamIssueNotFound', 'Issue was not found.')
          return base.getTeamIssueDetail(...args)
        },
      }),
    })
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    /**
     * Saves a limit of $3 for the first Work Item, in Refero, and changes the Work Item once it committed.
     *
     * @param expectedRevision - Revision of the limit before the save.
     * @param change - Deletes, replaces, or moves the Work Item.
     * @returns The body of the answer.
     */
    const saveBefore = async (expectedRevision: number, change: () => void): Promise<unknown> => {
      deleted = false
      projectOptions.detailKeys = {}
      projectOptions.detailAssignedProjectIds = { 'task-1': 'refero' }
      store.saveWorkItemCostLimit = async (...args: Parameters<typeof saveLimit>) => {
        const row = await saveLimit(...args)
        change()
        return row
      }
      const response = await save({ expectedRevision, limitMicroUsd: 3_000_000 }, `save-${expectedRevision}`)
      expect(response.status).toBe(200)
      // Nobody saved to the row again, so its revision does not show the change.
      expect(await store.getWorkItemCostLimit(workspaceId, 'core-team', 'task-1')).toMatchObject({ revision: expectedRevision + 1 })
      return await response.json()
    }

    expect(await saveBefore(0, () => { deleted = true })).toEqual({
      workItemReplaced: true, workItemId: 'task-1', workItemGeneration, revision: 1, limitMicroUsd: 3_000_000,
    })
    expect(await saveBefore(1, () => { projectOptions.detailKeys = { 'task-1': 'CORE-2' } })).toEqual({
      workItemReplaced: true, workItemId: 'task-1', workItemGeneration, revision: 2, limitMicroUsd: 3_000_000,
    })
    // Still the same Work Item, so the save is confirmed, but its amounts are the other Project's by now.
    expect(await saveBefore(2, () => { projectOptions.detailAssignedProjectIds = { 'task-1': 'secret' } })).toEqual({
      workItemId: 'task-1', workItemGeneration, revision: 3, limited: false, hasLimit: true, canManage: false,
    })
    expect(await saveBefore(3, () => {})).toMatchObject({ revision: 4, canManage: true, amounts: { workItemLimitMicroUsd: 3_000_000 } })
  })

  test('returns no amount of a Work Item created again between the authorization and the read of the limit', async () => {
    const { store, projectOptions } = await configureLimitedWorkItem(1_000_000, 5_000_000)
    projectOptions.teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }]
    const readLimit = store.getWorkItemCostLimit.bind(store)
    const saveLimit = store.saveWorkItemCostLimit.bind(store)
    await saveLimit(
      workspaceId, 'core-team', 'task-1',
      { expectedRevision: 0, expectedWorkItemGeneration: workItemGeneration, limitMicroUsd: 3_000_000 },
      'other@example.com', new Date(), 'successor-save', [],
    )
    /** Replaces or moves the Work Item just before the row is read; does nothing until a read sets it. */
    let change = () => {}
    /**
     * Applies the change, and then reads the row, as if the change committed after the authorization.
     *
     * @param args - Scope of the row.
     * @returns The row.
     */
    store.getWorkItemCostLimit = async (...args: Parameters<typeof readLimit>) => {
      change()
      return await readLimit(...args)
    }
    /**
     * Reads the limit while the Work Item changes from the first one, in Refero, to the given one.
     *
     * @param key - Key of the Work Item there is afterwards, or undefined when it is still the first one.
     * @param projectId - Project it is in.
     * @returns Status and body of the answer.
     */
    const readDuring = async (key: string | undefined, projectId: string) => {
      projectOptions.detailKeys = {}
      projectOptions.detailAssignedProjectIds = { 'task-1': 'refero' }
      change = () => {
        projectOptions.detailKeys = key === undefined ? {} : { 'task-1': key }
        projectOptions.detailAssignedProjectIds = { 'task-1': projectId }
      }
      const response = await app.request(url, { headers })
      return { status: response.status, body: await response.text() }
    }

    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }]
    const unchanged = await readDuring(undefined, 'refero')
    expect(unchanged.status).toBe(200)
    expect(unchanged.body).toContain('"workItemLimitMicroUsd":3000000')

    // The caller manages only the deleted Work Item's Project, and cannot see its successor.
    const hidden = await readDuring('CORE-2', 'secret')
    expect(hidden.status).toBe(404)
    expect(hidden.body).not.toContain('3000000')

    // They may see the successor without managing it, or manage it as well; or the Work Item only moved.
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'manager' }, { projectId: 'secret', role: 'viewer' }]
    for (const [key, projectId] of [['CORE-2', 'secret'], ['CORE-2', 'refero'], [undefined, 'secret']] as const) {
      const refused = await readDuring(key, projectId)
      expect(refused.status).toBe(503)
      expect(refused.body).toContain('temporarily_unavailable')
      expect(refused.body).not.toContain('3000000')
    }

    // A viewer sees no amount, but the reached state would compare the deleted one's mark with the successor's limit.
    projectOptions.projectAccesses = [{ projectId: 'refero', role: 'viewer' }]
    const viewed = await readDuring(undefined, 'refero')
    expect(viewed.status).toBe(200)
    for (const [key, projectId] of [['CORE-2', 'refero'], [undefined, 'secret']] as const) {
      const refused = await readDuring(key, projectId)
      expect(refused.status).toBe(projectId === 'secret' ? 404 : 503)
      expect(refused.body).not.toContain('"limited"')
    }
  })

  test('names an archived Team in the refusal of the read, so the Web does not offer a reload', async () => {
    await configureLimitedWorkItem(1_000_000, 5_000_000, 'admin')
    // An archived Team is left out of the active directory, like one that never existed.
    const read = await app.request('http://localhost/api/teams/archived-team/work-items/task-1/agent-cost-limit', { headers })
    expect(read.status).toBe(404)
    expect(await read.json()).toMatchObject({ code: 'TeamNotFound' })
  })
})
