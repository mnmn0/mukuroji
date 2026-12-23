import { describe, expect, test } from 'bun:test'
import { createAgentTasks } from './agent-tasks'
import type { AgentRunMutationFence, TeamIssueCommentResponseItem } from '@mukuroji/contracts'
import {
  AgentTaskError, type AgentCatalog, type AgentRunRecord, type AgentRunReportInput, type AgentRunReportResult, type AgentTask,
  type AgentWorkItemApi,
} from './work-item-api'

/** Creates a minimal validated canonical task projection. */
function task(id = 'one', patch: Partial<AgentTask> = {}): AgentTask {
  return {
    id, teamId: 'team', revision: 1, title: id, description: 'Original instructions',
    assigneeUserId: 'agent-member', workflowStatusId: 'todo', statusCategory: 'unstarted',
    priority: 'medium', dueDate: '', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    schedule: { mode: 'unscheduled', calendarPolicy: { timeZone: 'UTC', workingWeekdays: ['monday'], holidays: [] } },
    relationIds: [], customFieldValues: {}, ...patch,
  }
}

const catalog: AgentCatalog = {
  teamId: 'team', configurationRevision: 1,
  workItemTypes: [{ id: 'default', name: 'Task', customFields: [], workflow: {
    initialStatusId: 'todo', statuses: [
      { id: 'todo', name: 'Todo', category: 'unstarted', sortOrder: 0 },
      { id: 'coding', name: 'Coding', category: 'started', sortOrder: 1 },
      { id: 'review', name: 'Review', category: 'started', sortOrder: 2 },
      { id: 'shipped', name: 'Done', category: 'completed', sortOrder: 3 },
      { id: 'canceled', name: 'Canceled', category: 'canceled', sortOrder: 4 },
    ],
  } }],
  templates: [],
}

/** Scope shared by tests unless a test needs another instance or Project. */
const baseScope = { assigneeUserId: 'agent-member', agentName: 'test-agent', runtime: 'claude-code', instanceId: 'instance-a' } as const

/** Builds an in-memory CAS API with durable mutation receipts and run claims for lifecycle tests. */
function fixture(initial: AgentTask[] = [task()], overrides: Partial<AgentWorkItemApi> = {}) {
  const records = new Map(initial.map((item) => [item.id, structuredClone(item)]))
  const receipts = new Map<string, { fingerprint: string; task: AgentTask }>()
  const notes: string[] = []
  const reports: (AgentRunReportInput & { runId: string })[] = []
  const reportReceipts = new Map<string, { runId: string; result: AgentRunReportResult }>()
  const commentReceipts = new Map<string, { fingerprint: string; comment: TeamIssueCommentResponseItem }>()
  const fences: (AgentRunMutationFence | undefined)[] = []
  const runs = new Map<string, AgentRunRecord & { instanceId: string }>()
  let runSequence = 0
  /** Resume responses by idempotency key, like the API receipts. */
  const resumeReceipts = new Map<string, { fingerprint: string; response: Awaited<ReturnType<AgentWorkItemApi['resumeRun']>> }>()
  const startReceipts = new Map<string, { fingerprint: string; response: { run: AgentRunRecord; task: AgentTask } }>()
  /** Projects a stored run without the raw instance ID, as the server does. */
  const publicRun = ({ instanceId: _instanceId, ...run }: AgentRunRecord & { instanceId: string }): AgentRunRecord => structuredClone(run)
  const api: AgentWorkItemApi = {
    async catalog() { return catalog },
    async get(id) {
      const found = records.get(id)
      if (!found) throw new AgentTaskError('not_found', 'Not found')
      return structuredClone(found)
    },
    async list(filters) {
      return {
        items: [...records.values()].filter((item) =>
          (!filters.assigneeUserId || item.assigneeUserId === filters.assigneeUserId) &&
          (!filters.assignedProjectId || item.assignedProjectId === filters.assignedProjectId)),
        hasMore: false,
      }
    },
    async create(input) {
      // The server gives a Work Item without a schedule the Workspace calendar; this fake uses the
      // fixture's schedule.
      const { dueDate: _dueDate, schedule, ...fields } = input
      const created = task('created', { ...fields, ...(schedule ? { schedule } : {}) })
      records.set(created.id, created)
      return created
    },
    async update(id, input, key, fence) {
      fences.push(fence)
      const holder = [...runs.values()].find((run) => run.workItemId === id && run.state === 'active')
      if (holder && fence && holder.instanceId !== fence.agentInstanceId) throw new AgentTaskError('agent_run_conflict', 'Held')
      const fingerprint = JSON.stringify({ id, input })
      const receipt = receipts.get(key)
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new AgentTaskError('conflict', 'Different input')
        return structuredClone(receipt.task)
      }
      const before = records.get(id)
      if (!before || before.revision !== input.expectedRevision) throw new AgentTaskError('conflict', 'Changed')
      const status = catalog.workItemTypes[0].workflow.statuses.find((item) => item.id === input.workflowStatusId)
      const after: AgentTask = { ...before, revision: before.revision + 1,
        ...(input.title ? { title: input.title } : {}),
        ...(status ? { workflowStatusId: status.id, statusCategory: status.category } : {}),
      }
      records.set(id, after)
      receipts.set(key, { fingerprint, task: after })
      return structuredClone(after)
    },
    async comments() { return { items: [], hasMore: false } },
    async comment(id, body, key, _project, _assignee, fence) {
      fences.push(fence)
      // Like the server, one key holds one receipt per credential whichever endpoint saved it.
      const fingerprint = JSON.stringify({ id, body, fence })
      const replay = commentReceipts.get(key)
      if (reportReceipts.has(key) || (replay && replay.fingerprint !== fingerprint)) throw new AgentTaskError('idempotency_conflict', 'Different request')
      if (replay) return structuredClone(replay.comment)
      notes.push(body)
      const comment = { id: 'comment', actorUserId: 'agent-member', body, createdAt: '2026-09-01T00:00:00.000Z' }
      commentReceipts.set(key, { fingerprint, comment })
      return structuredClone(comment)
    },
    async startRun(id, input, key) {
      const replay = startReceipts.get(key)
      if (replay) {
        if (replay.fingerprint !== JSON.stringify({ id, input })) throw new AgentTaskError('conflict', 'Different input')
        return structuredClone(replay.response)
      }
      if ([...runs.values()].some((run) => run.workItemId === id && run.state === 'active')) {
        throw new AgentTaskError('agent_run_conflict', 'Held')
      }
      const started = await api.update(id, { expectedRevision: input.expectedRevision, workflowStatusId: input.workflowStatusId }, key)
      runSequence += 1
      const run = {
        schemaVersion: 1 as const, runId: `run_00000000-0000-4000-8000-${String(runSequence).padStart(12, '0')}`,
        teamId: 'team', workItemId: id, assigneeUserId: 'agent-member', runtime: input.runtime, agentName: input.agentName,
        state: 'active' as const, startRevision: started.revision, leaseMinutes: 30, startedAt: '2026-09-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-09-01T00:00:00.000Z', leaseExpiresAt: '2026-09-01T00:30:00.000Z', stalled: false, reportCount: 0,
        instanceId: input.instanceId,
      }
      runs.set(run.runId, run)
      const response = { run: publicRun(run), task: started }
      startReceipts.set(key, { fingerprint: JSON.stringify({ id, input }), response })
      return structuredClone(response)
    },
    /**
     * Lists active runs matching the filters.
     *
     * @param filters - Assignee and instance restrictions.
     * @returns One page of active runs.
     */
    async listActiveRuns(filters) {
      return { items: [...runs.values()].filter((run) => run.state === 'active' &&
        (!filters.instanceId || run.instanceId === filters.instanceId) &&
        (!filters.assigneeUserId || run.assigneeUserId === filters.assigneeUserId)).map(publicRun), hasMore: false }
    },
    /**
     * Saves a structured report for an active run of the same instance, labelling its comment like the server.
     *
     * @param runId - Reporting run.
     * @param instanceId - Instance that started the run.
     * @param input - Report fields.
     * @param key - Idempotency key; a reused key replays the saved response like the server.
     * @returns The report, its comment, and the run.
     */
    async reportRun(runId, instanceId, input, key) {
      const replay = reportReceipts.get(key)
      if (commentReceipts.has(key)) throw new AgentTaskError('idempotency_conflict', 'Different request')
      if (replay) {
        if (replay.runId !== runId) throw new AgentTaskError('idempotency_conflict', 'Different request')
        return structuredClone(replay.result)
      }
      const run = runs.get(runId)
      if (!run || run.state !== 'active' || run.instanceId !== instanceId) throw new AgentTaskError('agent_run_not_active', 'Finished')
      const body = `[${run.agentName}]\n\n${input.message}`
      notes.push(body)
      reports.push({ runId, ...input })
      const reported = { ...run, reportCount: run.reportCount + 1 }
      runs.set(runId, reported)
      const result = {
        report: {
          schemaVersion: 1 as const, runId, teamId: 'team', workItemId: run.workItemId, sequence: reported.reportCount,
          kind: input.kind ?? 'progress', commentId: 'comment', verifications: input.verifications ?? [],
          artifacts: input.artifacts ?? [], createdAt: '2026-09-01T00:10:00.000Z',
        },
        comment: { id: 'comment', actorUserId: 'agent-member', body, createdAt: '2026-09-01T00:10:00.000Z' },
        run: publicRun(reported),
      }
      reportReceipts.set(key, { runId, result })
      return structuredClone(result)
    },
    /**
     * Supersedes a stalled run of another instance and starts this instance's run.
     *
     * @param id - Task ID.
     * @param runId - Stalled run.
     * @param input - Runtime, agent name, and instance of the caller.
     * @returns The new run and the superseded run.
     */
    async takeOverRun(id, runId, input) {
      const stalled = runs.get(runId)
      if (!stalled || stalled.state !== 'active' || stalled.workItemId !== id) throw new AgentTaskError('agent_run_not_active', 'Finished')
      if (stalled.instanceId === input.instanceId) throw new AgentTaskError('agent_run_conflict', 'Same instance')
      const superseded = { ...stalled, state: 'finished' as const, outcome: 'superseded' as const, finishedBy: 'agent-member', finishedAt: '2026-09-01T01:00:00.000Z' }
      runs.set(runId, superseded)
      runSequence += 1
      const run = { ...stalled, runId: `run_00000000-0000-4000-8000-${String(runSequence).padStart(12, '0')}`, instanceId: input.instanceId, runtime: input.runtime, agentName: input.agentName }
      runs.set(run.runId, run)
      return { run: publicRun(run), supersededRun: publicRun(superseded) }
    },
    /**
     * Resumes a started task that no run claims, linked to its newest run, as the server does.
     *
     * @param id - Task ID.
     * @param input - Revision and identity of the caller.
     * @returns The new run and the run it resumes.
     */
    async resumeRun(id, input, key) {
      // Like the API, a committed resume replays its receipt for the same key and input only.
      const receipt = resumeReceipts.get(key)
      if (receipt) {
        if (receipt.fingerprint !== JSON.stringify({ id, input })) throw new AgentTaskError('conflict', 'Different input')
        return structuredClone(receipt.response)
      }
      const current = records.get(id)
      if (!current || current.revision !== input.expectedRevision) throw new AgentTaskError('conflict', 'Changed')
      if (current.statusCategory !== 'started') throw new AgentTaskError('invalid_transition', 'Not started')
      if ([...runs.values()].some((run) => run.workItemId === id && run.state === 'active')) throw new AgentTaskError('agent_run_conflict', 'Held')
      const previous = [...runs.values()].filter((run) => run.workItemId === id).at(-1)
      if (input.expectedPreviousRunId !== undefined && previous?.runId !== input.expectedPreviousRunId) {
        throw new AgentTaskError('conflict', 'Another run came after the expected one')
      }
      runSequence += 1
      const run = {
        schemaVersion: 1 as const, runId: `run_00000000-0000-4000-8000-${String(runSequence).padStart(12, '0')}`,
        teamId: 'team', workItemId: id, assigneeUserId: 'agent-member', runtime: input.runtime, agentName: input.agentName,
        state: 'active' as const, startRevision: current.revision, leaseMinutes: 30, startedAt: '2026-09-01T02:00:00.000Z',
        lastHeartbeatAt: '2026-09-01T02:00:00.000Z', leaseExpiresAt: '2026-09-01T02:30:00.000Z', stalled: false, reportCount: 0,
        instanceId: input.instanceId,
      }
      runs.set(run.runId, run)
      const response = { run: publicRun(run), ...(previous === undefined ? {} : { resumedFromRun: publicRun(previous) }) }
      resumeReceipts.set(key, { fingerprint: JSON.stringify({ id, input }), response })
      return structuredClone(response)
    },
    /**
     * Returns the newest run of a task.
     *
     * @param id - Task ID.
     * @returns The newest run, or undefined.
     */
    async latestRun(id) {
      const run = [...runs.values()].filter((candidate) => candidate.workItemId === id).at(-1)
      return run === undefined ? undefined : publicRun(run)
    },
    /**
     * Returns the active run of a task when it matches the requested owner.
     *
     * @param id - Task ID.
     * @param owner - Assignee and instance the run must belong to.
     * @returns The claiming run, or undefined.
     */
    async claimedRun(id, owner = {}) {
      const run = [...runs.values()].find((candidate) => candidate.workItemId === id && candidate.state === 'active')
      return run && (!owner.instanceId || run.instanceId === owner.instanceId) &&
        (!owner.assigneeUserId || run.assigneeUserId === owner.assigneeUserId) ? publicRun(run) : undefined
    },
    async getRun(runId) {
      const run = runs.get(runId)
      if (!run) throw new AgentTaskError('not_found', 'Not found')
      return publicRun(run)
    },
    async heartbeat(runId, instanceId) {
      if (runs.get(runId)?.instanceId !== instanceId) throw new AgentTaskError('agent_run_conflict', 'Another instance')
      return api.getRun(runId)
    },
    async finishRun(runId, outcome, instanceId) {
      const run = runs.get(runId)
      if (!run) throw new AgentTaskError('not_found', 'Not found')
      if (run.state !== 'active') throw new AgentTaskError('agent_run_not_active', 'Finished')
      if (run.instanceId !== instanceId) throw new AgentTaskError('agent_run_conflict', 'Another instance')
      runs.set(runId, { ...run, state: 'finished', outcome, finishedBy: 'agent', finishedAt: '2026-09-01T01:00:00.000Z' })
      return api.getRun(runId)
    },
    async agentSettings() {
      return { schemaVersion: 1, teamId: 'team', revision: 0, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true, readyStatusIds: [], resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [] }
    },
    /**
     * Reads the Team's tasks whose AI cost reached their limit, as the MCP does after a report.
     *
     * @returns No tasks, so no report carries a cost limit notice unless a test overrides this.
     */
    async costLimitedWorkItemIds() { return [] },
    async acceptanceCriteria() { return [] },
    async effort() { return undefined },
    async actualDates() { return undefined },
    async taskKey() { return undefined },
    async hierarchy() { return undefined },
    async completionGate() { return undefined },
    async relatedDocuments() { return undefined },
    async questions() { return undefined },
    async projectCharter() { return undefined },
    async document() { throw new AgentTaskError('not_found', 'Not found') },
    async attachments() { return undefined },
    async attachmentDownload() { throw new AgentTaskError('not_found', 'Not found') },
    ...overrides,
  }
  /** Releases a run as a person would from the Web application. */
  const release = (runId: string) => {
    const run = runs.get(runId)
    if (run) runs.set(runId, { ...run, state: 'finished', outcome: 'released', finishedBy: 'member', finishedAt: '2026-09-01T01:00:00.000Z' })
  }
  return { api, records, notes, reports, fences, runs, release, service: createAgentTasks(api, baseScope) }
}

describe('agent task lifecycle', () => {
  test('skips tasks whose Project does not allow this runtime and selects the next eligible one (#872)', async () => {
    const rows = [
      task('codex-only', { priority: 'high', assignedProjectId: 'locked' }),
      task('open', { priority: 'low', assignedProjectId: 'open-project' }),
    ]
    const { service } = fixture(rows, {
      async agentSettings() {
        return {
          schemaVersion: 1, teamId: 'team', revision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
          readyStatusIds: [], resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {},
          projectAllowedRuntimes: { locked: ['codex'] }, costLimitedWorkItemIds: [],
        }
      },
    })
    // The higher-ranked task would be refused with runtime_not_allowed, so it is reported and skipped.
    expect(await service.next({})).toMatchObject({
      action: 'start',
      task: { id: 'open' },
      skipped: [{ taskId: 'codex-only', reason: 'runtime_not_allowed' }],
    })
  })

  test('reads only own Project entries, so a Project named like an inherited member is unrestricted (#872)', async () => {
    const rows = [
      task('codex-only', { priority: 'high', assignedProjectId: 'locked' }),
      task('inherited-name', { priority: 'low', assignedProjectId: 'constructor' }),
    ]
    const { service } = fixture(rows, {
      async agentSettings() {
        return {
          schemaVersion: 1, teamId: 'team', revision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
          readyStatusIds: [], resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {},
          projectAllowedRuntimes: { locked: ['codex'] }, costLimitedWorkItemIds: [],
        }
      },
    })
    expect(await service.next({})).toMatchObject({
      action: 'start',
      task: { id: 'inherited-name' },
      skipped: [{ taskId: 'codex-only', reason: 'runtime_not_allowed' }],
    })
  })

  test('starts a handed task only while it is the one created at the handed time (ADR 0147)', async () => {
    const { service, api } = fixture([task('one')])
    const inputs: unknown[] = []
    const startRun = api.startRun.bind(api)
    api.startRun = async (id, input, key) => {
      inputs.push(input)
      return startRun(id, input, key)
    }
    await expect(service.transition('one', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000901', { createdAt: '2020-01-01T00:00:00.000Z', key: 'ONE-1' }))
      .rejects.toMatchObject({ code: 'conflict' })
    expect(inputs).toEqual([])
    const started = await service.transition('one', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000902', { createdAt: '2026-09-01T00:00:00.000Z', key: 'ONE-1' })
    expect(started).toHaveProperty('run')
    // The server checks it again in the start transaction.
    expect(inputs).toEqual([expect.objectContaining({ expectedCreatedAt: '2026-09-01T00:00:00.000Z', expectedKey: 'ONE-1' })])
  })

  test('reads a handed task only while it is the one created at the handed time (ADR 0147)', async () => {
    const { service, api } = fixture([task('one', { key: 'ONE-1' })])
    const detailReads: string[] = []
    const acceptanceCriteria = api.acceptanceCriteria.bind(api)
    api.acceptanceCriteria = async (id) => {
      detailReads.push(id)
      return acceptanceCriteria(id)
    }
    for (const handed of [
      { createdAt: '2020-01-01T00:00:00.000Z', key: 'ONE-1' },
      { createdAt: '2026-09-01T00:00:00.000Z', key: 'ONE-999' },
      { createdAt: '2026-09-01T00:00:00.000Z', key: null },
    ]) {
      await expect(service.get('one', handed)).rejects.toMatchObject({ code: 'conflict' })
    }
    // Nothing about another task under the ID was read for the agent.
    expect(detailReads).toEqual([])
    expect(await service.get('one', { createdAt: '2026-09-01T00:00:00.000Z', key: 'ONE-1' })).toMatchObject({ task: { id: 'one', key: 'ONE-1' } })
    expect(detailReads).toEqual(['one'])
  })

  test('reads a handed task only while it stays in the Project it was handed in (ADR 0147)', async () => {
    const { service, api } = fixture([task('none', { key: 'NONE-1' }), task('core', { key: 'CORE-1', assignedProjectId: 'p1' })])
    const detailReads: string[] = []
    const acceptanceCriteria = api.acceptanceCriteria.bind(api)
    api.acceptanceCriteria = async (id) => {
      detailReads.push(id)
      return acceptanceCriteria(id)
    }
    const createdAt = '2026-09-01T00:00:00.000Z'
    // Handed without a Project, now in one; handed in one Project, now in another or in none.
    await expect(service.get('core', { createdAt, key: 'CORE-1', projectId: null })).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.get('core', { createdAt, key: 'CORE-1', projectId: 'p2' })).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.get('none', { createdAt, key: 'NONE-1', projectId: 'p1' })).rejects.toMatchObject({ code: 'conflict' })
    expect(detailReads).toEqual([])
    expect(await service.get('none', { createdAt, key: 'NONE-1', projectId: null })).toMatchObject({ task: { id: 'none' } })
    expect(await service.get('core', { createdAt, key: 'CORE-1', projectId: 'p1' })).toMatchObject({ task: { id: 'core' } })
    expect(detailReads).toEqual(['none', 'core'])
  })

  test('refuses a handed task moved into a Project while its details were read (ADR 0147)', async () => {
    const { service, api } = fixture([task('none', { key: 'NONE-1' })])
    const get = api.get.bind(api)
    let moved = false
    api.get = async (id) => ({ ...(await get(id)), ...(moved ? { assignedProjectId: 'p1' } : {}) })
    const acceptanceCriteria = api.acceptanceCriteria.bind(api)
    api.acceptanceCriteria = async (id) => {
      moved = true
      return acceptanceCriteria(id)
    }
    await expect(service.get('none', { createdAt: '2026-09-01T00:00:00.000Z', key: 'NONE-1', projectId: null })).rejects.toMatchObject({ code: 'conflict' })
  })

  test('asks for another read of a handed task that moved to a Project and back while its details were read (ADR 0147)', async () => {
    const { service, api } = fixture([task('none', { key: 'NONE-1' })])
    const get = api.get.bind(api)
    let reads = 0
    // The second read sees the task back without a Project, at a later revision.
    api.get = async (id) => {
      const read = await get(id)
      reads += 1
      return reads > 1 ? { ...read, revision: read.revision + 2 } : read
    }
    await expect(service.get('none', { createdAt: '2026-09-01T00:00:00.000Z', key: 'NONE-1', projectId: null }))
      .rejects.toMatchObject({ code: 'conflict', retryable: true })
  })

  test('refuses a handed task moved out of the configured Project as conflict, not out_of_scope (ADR 0147)', async () => {
    const { api } = fixture([task('core', { key: 'CORE-1', assignedProjectId: 'p2' })])
    const scoped = createAgentTasks(api, { ...baseScope, assignedProjectId: 'p1' })
    await expect(scoped.get('core', { createdAt: '2026-09-01T00:00:00.000Z', key: 'CORE-1', projectId: 'p1' }))
      .rejects.toMatchObject({ code: 'conflict', retryable: false })
    await expect(scoped.get('core')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  test('skips tasks whose AI cost reached their limit, for a resume and for a start (ADR 0149)', async () => {
    const settings = fixture().api.agentSettings
    let costLimitedWorkItemIds: string[] = []
    const rows = [task('paused', { priority: 'high' }), task('limited', { priority: 'high' }), task('open', { priority: 'low' })]
    const { service } = fixture(rows, {
      /**
       * Reads the Team Agent settings and agent context that `get_next_task` uses to pick a task.
       *
       * @returns Settings that offer `coding` tasks for resume, with the cost-limited tasks the test set so far.
       */
      async agentSettings() { return { ...(await settings()), resumableStatusIds: ['coding'], costLimitedWorkItemIds } },
    })
    const started = await service.transition('paused', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000501')
    if (!('run' in started)) throw new Error('start_task must return a run.')
    await service.finishRun(started.run.runId, 'paused', '00000000-0000-4000-8000-000000000502')
    expect(await service.next({})).toMatchObject({ action: 'resume', task: { id: 'paused' } })
    // The server would refuse both, so neither is offered and both are reported.
    costLimitedWorkItemIds = ['paused', 'limited']
    expect(await service.next({})).toMatchObject({
      action: 'start',
      task: { id: 'open' },
      skipped: [{ taskId: 'paused', reason: 'cost_limit_exceeded' }, { taskId: 'limited', reason: 'cost_limit_exceeded' }],
    })
  })

  test('tells the agent to hand off and finish once its run\'s task reached the AI cost limit (ADR 0149)', async () => {
    let costLimitedWorkItemIds: string[] = []
    let contextUnavailable = false
    const { service, api } = fixture([task('one')], {
      /**
       * Reads the cost-limited tasks the MCP checks after a report, apart from the run settings.
       *
       * @returns The cost-limited tasks the test set so far.
       * @throws AgentTaskError `unavailable` once the test makes the agent context unreadable.
       */
      async costLimitedWorkItemIds() {
        if (contextUnavailable) throw new AgentTaskError('unavailable', 'Down', true)
        return costLimitedWorkItemIds
      },
    })
    const started = await service.transition('one', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000601')
    if (!('run' in started)) throw new Error('start_task must return a run.')
    expect(await service.report('one', { message: 'Halfway' }, '00000000-0000-4000-8000-000000000602', started.run.runId))
      .not.toHaveProperty('costLimitNotice')
    costLimitedWorkItemIds = ['one']
    expect(await service.report('one', { message: 'Tests pass', kind: 'verification' }, '00000000-0000-4000-8000-000000000603'))
      .toMatchObject({ report: { sequence: 2 }, costLimitNotice: expect.stringContaining('handoff') })
    // The report is saved before the limit is read, so an unreadable context only drops the notice.
    contextUnavailable = true
    const saved = await service.report('one', { message: 'Still going' }, '00000000-0000-4000-8000-000000000604', started.run.runId)
    expect(saved).toMatchObject({ report: { sequence: 3 } })
    expect(saved).not.toHaveProperty('costLimitNotice')

    // A report replayed after its run finished is only acknowledged: the run no longer needs stopping.
    contextUnavailable = false
    await service.finishRun(started.run.runId, 'paused', '00000000-0000-4000-8000-000000000605')
    const replayed = await service.report('one', { message: 'Tests pass', kind: 'verification' }, '00000000-0000-4000-8000-000000000603', started.run.runId)
    expect(replayed).toMatchObject({ report: { sequence: 2 } })
    expect(replayed).not.toHaveProperty('costLimitNotice')
    // A replay still shows the run active as first saved, so a run that cannot be read now gets no stop step.
    const readRun = api.getRun
    let runReads = 0
    /**
     * Reads the run for the report's own checks, then fails the read made after the replay.
     * @param runId - Run to read.
     * @returns The run while the report checks it.
     */
    api.getRun = async (runId) => {
      runReads += 1
      if (runReads > 1) throw new AgentTaskError('unavailable', 'Down', true)
      return readRun(runId)
    }
    const unreadable = await service.report('one', { message: 'Tests pass', kind: 'verification' }, '00000000-0000-4000-8000-000000000603', started.run.runId)
    expect(unreadable).toMatchObject({ report: { sequence: 2 }, run: { state: 'active' } })
    expect(unreadable).not.toHaveProperty('costLimitNotice')
  })

  test('confirms a saved report without the notice when the AI cost limit is not read within its bound (ADR 0149)', async () => {
    let givenUp = false
    const { api } = fixture([task('one')], {
      /**
       * Answers only once the notice's own bound gives the read up, like an agent context read that
       * outlasts it, and then fails the way the API port reports a request it gave up.
       *
       * @param signal - Bound of the notice's reads.
       * @returns Never; it rejects as retryable once the bound aborts the read.
       */
      async costLimitedWorkItemIds(signal?: AbortSignal) {
        return await new Promise<string[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            givenUp = true
            reject(new AgentTaskError('transport', 'The API request failed or timed out.', true))
          }, { once: true })
        })
      },
    })
    const service = createAgentTasks(api, baseScope, 20)
    const started = await service.transition('one', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000701')
    if (!('run' in started)) throw new Error('start_task must return a run.')
    const askedAt = Date.now()
    const saved = await service.report('one', { message: 'Halfway' }, '00000000-0000-4000-8000-000000000702', started.run.runId)
    // The report is saved before the limit is read, so the agent's confirmation does not wait for it.
    expect(saved).toMatchObject({ report: { sequence: 1 } })
    expect(saved).not.toHaveProperty('costLimitNotice')
    expect(givenUp).toBe(true)
    expect(Date.now() - askedAt).toBeLessThan(1_000)
  })

  test('offers a paused started task for resume before new work and resumes it with a linked run', async () => {
    const rows = [task('paused', { priority: 'low' }), task('fresh', { priority: 'high' })]
    const { service, records } = fixture(rows, {
      async agentSettings() {
        return {
          schemaVersion: 1, teamId: 'team', revision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
          readyStatusIds: [], resumableStatusIds: ['coding'], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
        }
      },
    })
    const started = await service.transition('paused', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000101')
    if (!('run' in started)) throw new Error('start_task must return a run.')
    await service.finishRun(started.run.runId, 'paused', '00000000-0000-4000-8000-000000000102')
    // A started task without a holder is resumed, not started again.
    await expect(service.transition('paused', 2, 'coding', 'start', '00000000-0000-4000-8000-000000000103'))
      .rejects.toMatchObject({ code: 'invalid_transition', message: expect.stringContaining('resume_task') })
    expect(await service.next({})).toMatchObject({
      action: 'resume', task: { id: 'paused' }, resumedFromRun: { runId: started.run.runId, outcome: 'paused' },
    })
    // An offer names the run it was made for; a resume after another run is refused.
    await expect(service.resume('paused', 2, '00000000-0000-4000-8000-000000000107', 'run_00000000-0000-4000-8000-000000000999'))
      .rejects.toMatchObject({ code: 'conflict' })
    const resumed = await service.resume('paused', 2, '00000000-0000-4000-8000-000000000104', started.run.runId)
    expect(resumed.resumedFromRun?.runId).toBe(started.run.runId)
    // A retry after a lost response replays the committed resume instead of meeting its own run.
    expect(await service.resume('paused', 2, '00000000-0000-4000-8000-000000000104', started.run.runId)).toEqual(resumed)
    expect(resumed.run).toMatchObject({ state: 'active', workItemId: 'paused' })
    expect(records.get('paused')?.workflowStatusId).toBe('coding')
    // The new run is this instance's run, so the task is in progress and a structured report reaches it.
    expect(await service.next({})).toMatchObject({ action: 'in_progress', task: { id: 'paused' } })
    expect(await service.report('paused', { message: 'Fixed review comments', kind: 'verification', verifications: [{ command: 'bun test', status: 'passed' }] }, '00000000-0000-4000-8000-000000000105'))
      .toMatchObject({ report: { runId: resumed.run.runId } })
    await expect(service.resume('paused', 2, '00000000-0000-4000-8000-000000000106')).rejects.toMatchObject({ code: 'already_running' })
  })

  test('offers no resume until the Team chooses resumable statuses, but resumes when asked', async () => {
    const { service } = fixture([task('paused', { priority: 'high' }), task('fresh', { priority: 'low' })])
    const started = await service.transition('paused', 1, 'review', 'start', '00000000-0000-4000-8000-000000000401')
    if (!('run' in started)) throw new Error('start_task must return a run.')
    await service.finishRun(started.run.runId, 'paused', '00000000-0000-4000-8000-000000000402')
    // A task paused while it waits for review is not offered straight back.
    expect(await service.next({})).toMatchObject({ action: 'start', task: { id: 'fresh' }, skipped: [] })
    expect((await service.resume('paused', 2, '00000000-0000-4000-8000-000000000403')).resumedFromRun?.runId).toBe(started.run.runId)
  })

  test('offers no new work while the Team does not accept new runs, but keeps reporting the run it holds', async () => {
    let acceptNewRuns = false
    const settings = fixture().api.agentSettings
    const { service } = fixture([task('held', { priority: 'high' }), task('fresh', { priority: 'low' })], {
      async agentSettings() { return { ...(await settings()), acceptNewRuns } },
    })
    expect(await service.next({})).toMatchObject({ action: 'none', task: null, acceptingNewRuns: false })
    // get_configuration shows the switch, so an agent can see why no task is offered.
    expect((await service.configuration()).agentSettings.acceptNewRuns).toBe(false)
    acceptNewRuns = true
    expect((await service.configuration()).agentSettings.acceptNewRuns).toBe(true)
    await service.transition('held', 1, 'review', 'start', '00000000-0000-4000-8000-000000000411')
    acceptNewRuns = false
    expect(await service.next({})).toMatchObject({ action: 'in_progress', task: { id: 'held' } })
  })

  test('does not offer started tasks whose newest run failed or that are outside the resumable statuses', async () => {
    const rows = [
      task('failed', { priority: 'high' }), task('review', { priority: 'high' }), task('waiting', { priority: 'high' }),
      task('fresh', { priority: 'low' }),
    ]
    const { service, records, api } = fixture(rows, {
      async agentSettings() {
        return {
          schemaVersion: 1, teamId: 'team', revision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
          readyStatusIds: [], resumableStatusIds: ['coding'], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
        }
      },
    })
    const failed = await service.transition('failed', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000201')
    const review = await service.transition('review', 1, 'review', 'start', '00000000-0000-4000-8000-000000000202')
    if (!('run' in failed) || !('run' in review)) throw new Error('start_task must return a run.')
    await service.finishRun(failed.run.runId, 'failed', '00000000-0000-4000-8000-000000000203')
    await service.finishRun(review.run.runId, 'paused', '00000000-0000-4000-8000-000000000204')
    // A task paused on a dependency that is still open is not offered again until the dependency resolves.
    const waiting = await service.transition('waiting', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000205')
    if (!('run' in waiting)) throw new Error('start_task must return a run.')
    await service.finishRun(waiting.run.runId, 'paused', '00000000-0000-4000-8000-000000000206')
    const paused = records.get('waiting')
    if (!paused) throw new Error('Missing task.')
    records.set('waiting', { ...paused, relationIds: ['blockedBy:missing'] })
    const latestReads: string[] = []
    const latestRun = api.latestRun.bind(api)
    api.latestRun = async (id) => { latestReads.push(id); return latestRun(id) }
    expect(await service.next({})).toMatchObject({
      action: 'start', task: { id: 'fresh' }, blockedCount: 1,
      skipped: [{ taskId: 'waiting', reason: 'blocked' }],
    })
    // A task in a status the Team does not resume from costs no read of its runs.
    expect(latestReads).toEqual(['failed', 'waiting'])
    expect((await service.configuration()).agentSettings.resumableStatusIds).toEqual(['coding'])
    // A rate limited search for resumes does not keep ready work from being selected.
    api.latestRun = async () => { throw new AgentTaskError('rate_limited', 'Slow down', true, 60) }
    expect(await service.next({})).toMatchObject({
      action: 'start', task: { id: 'fresh' }, skipped: [{ taskId: 'failed', reason: 'resume_unchecked' }],
    })
    // So does one that is rate limited while it reads the blockers of a paused task.
    api.latestRun = latestRun
    const blocker = api.get.bind(api)
    api.get = async (id) => {
      if (id === 'missing') throw new AgentTaskError('rate_limited', 'Slow down', true, 60)
      return blocker(id)
    }
    expect(await service.next({})).toMatchObject({
      action: 'start', task: { id: 'fresh' }, skipped: [{ taskId: 'waiting', reason: 'resume_unchecked' }],
    })
  })

  test('stops looking for resumes after its read budget and still selects ready work', async () => {
    const stuck = Array.from({ length: 30 }, (_, index) => task(`stuck-${String(index).padStart(2, '0')}`, {
      priority: 'high', statusCategory: 'started', workflowStatusId: 'coding',
    }))
    const { service, api } = fixture([...stuck, task('fresh', { priority: 'low' })], {
      async agentSettings() {
        return {
          schemaVersion: 1, teamId: 'team', revision: 1, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
          readyStatusIds: [], resumableStatusIds: ['coding'], requireAcceptanceCriteria: false, requireOriginReview: false, projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
        }
      },
    })
    // None of the started tasks has a run, so none of them can be offered for resume.
    let latestReads = 0
    const latestRun = api.latestRun.bind(api)
    api.latestRun = async (id) => { latestReads += 1; return latestRun(id) }
    // The first task the search did not check is reported, so the agent can look at it itself.
    expect(await service.next({})).toMatchObject({
      action: 'start', task: { id: 'fresh' }, skipped: [{ taskId: 'stuck-20', reason: 'resume_unchecked' }],
    })
    expect(latestReads).toBe(20)
  })

  test('refuses to resume a task another instance holds or that is not started', async () => {
    const { api, service } = fixture([task('held'), task('todo')])
    const other = createAgentTasks(api, { ...baseScope, instanceId: 'instance-b' })
    await other.transition('held', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000301')
    await expect(service.resume('held', 2, '00000000-0000-4000-8000-000000000302')).rejects.toMatchObject({ code: 'agent_run_conflict' })
    await expect(service.resume('todo', 1, '00000000-0000-4000-8000-000000000303')).rejects.toMatchObject({ code: 'invalid_transition' })
    await expect(service.resume('todo', 5, '00000000-0000-4000-8000-000000000304')).rejects.toMatchObject({ code: 'conflict' })
  })

  test('replays a committed resume after another instance holds the task, and keeps conflicts of other holders', async () => {
    const { api, service } = fixture([task('paused')])
    const other = createAgentTasks(api, { ...baseScope, instanceId: 'instance-b' })
    const started = await service.transition('paused', 1, 'coding', 'start', '00000000-0000-4000-8000-000000000501')
    if (!('run' in started)) throw new Error('start_task must return a run.')
    await service.finishRun(started.run.runId, 'paused', '00000000-0000-4000-8000-000000000502')
    const resumed = await service.resume('paused', 2, '00000000-0000-4000-8000-000000000503')
    // The response was lost; meanwhile the run ended and another instance resumed the task.
    await service.finishRun(resumed.run.runId, 'paused', '00000000-0000-4000-8000-000000000504')
    await other.resume('paused', 2, '00000000-0000-4000-8000-000000000505')
    expect(await service.resume('paused', 2, '00000000-0000-4000-8000-000000000503')).toEqual(resumed)
    // A new resume meets the other instance's run and is not reported as this instance's own.
    await expect(service.resume('paused', 2, '00000000-0000-4000-8000-000000000506')).rejects.toMatchObject({ code: 'agent_run_conflict' })
  })

  test('selects ready work across empty pages by priority, then due date, while skipping blockers', async () => {
    const rows = [task('low', { priority: 'low' }), task('later', { priority: 'high', dueDate: '2026-10-03' }),
      task('next', { priority: 'high', dueDate: '2026-10-01' }), task('blocked', { priority: 'high', dueDate: '2026-09-01', relationIds: ['blockedBy:missing'] })]
    let pages = 0
    const { service } = fixture(rows, {
      async list(_filters, cursor) {
        pages += 1
        return cursor ? { items: rows, hasMore: false } : { items: [], hasMore: true, nextCursor: 'page2' }
      },
    })
    expect(await service.next({})).toMatchObject({ action: 'start', task: { id: 'next' }, blockedCount: 1 })
    expect(pages).toBe(2)
  })

  test('offers only tasks in a ready status and returns the Team and Project briefs', async () => {
    const settings = {
      schemaVersion: 1 as const, teamId: 'team', revision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
      readyStatusIds: ['ready'], resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: false, brief: 'Run bun test.', projectBriefs: { web: 'Add a story.' }, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
    }
    const rows = [task('todo-first', { priority: 'high' }), task('ready-later', { workflowStatusId: 'ready', priority: 'low' })]
    const { api, service } = fixture(rows, { async agentSettings() { return settings } })
    expect(await service.next({})).toMatchObject({
      action: 'start', task: { id: 'ready-later' }, skipped: [{ taskId: 'todo-first', reason: 'not_ready' }],
    })
    expect(await service.configuration()).toMatchObject({ agentSettings: { readyStatusIds: ['ready'] }, brief: 'Run bun test.' })
    expect(await service.brief('web')).toBe('Run bun test.\n\nAdd a story.')
    expect(await service.brief('cdk')).toBe('Run bun test.')
    // Inherited properties are never briefs.
    expect(await service.brief('__proto__')).toBe('Run bun test.')
    expect(await service.brief('constructor')).toBe('Run bun test.')
    const scoped = createAgentTasks(api, { ...baseScope, assignedProjectId: 'web' })
    expect(await scoped.configuration()).toMatchObject({ brief: 'Run bun test.\n\nAdd a story.' })
    await expect(scoped.brief('cdk')).rejects.toMatchObject({ code: 'out_of_scope' })
    // Without any brief, both read as null; without ready statuses, every unstarted task is ready.
    const plain = fixture(rows)
    expect(await plain.service.configuration()).toMatchObject({ brief: null })
    expect(await plain.service.next({})).toMatchObject({ action: 'start', task: { id: 'todo-first' } })
  })

  test('returns the configured Project charter in the configuration and null when it cannot be read', async () => {
    const charter = {
      schemaVersion: 1 as const, teamId: 'team', projectId: 'web', lifecycleState: 'active' as const, revision: 3,
      code: 'WEB', purpose: 'Ship the Web app', tags: ['frontend'], repositoryUrls: ['https://example.com/web'],
    }
    const reads: string[] = []
    const { api } = fixture([task()], {
      async projectCharter(projectId) {
        reads.push(projectId)
        return charter
      },
    })
    expect(await createAgentTasks(api, { ...baseScope, assignedProjectId: 'web' }).configuration())
      .toMatchObject({ projectCharter: charter })
    expect(reads).toEqual(['web'])
    // Without a configured Project there is no charter to read.
    expect(await createAgentTasks(api, baseScope).configuration()).toMatchObject({ projectCharter: null })
    expect(reads).toEqual(['web'])

    const oldServer = fixture([task()], { async projectCharter() { return undefined } })
    expect(await createAgentTasks(oldServer.api, { ...baseScope, assignedProjectId: 'web' }).configuration())
      .toMatchObject({ projectCharter: null })
    const hidden = fixture([task()], { async projectCharter() { throw new AgentTaskError('forbidden', 'Denied') } })
    expect(await createAgentTasks(hidden.api, { ...baseScope, assignedProjectId: 'web' }).configuration())
      .toMatchObject({ projectCharter: null })
    const outage = fixture([task()], { async projectCharter() { throw new AgentTaskError('unavailable', 'Down', true) } })
    await expect(createAgentTasks(outage.api, { ...baseScope, assignedProjectId: 'web' }).configuration())
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  test('skips external tasks nobody checked when the Team requires a check', async () => {
    const settings = {
      schemaVersion: 1 as const, teamId: 'team', revision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
      readyStatusIds: [], resumableStatusIds: [], requireAcceptanceCriteria: false, requireOriginReview: true, projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
    }
    const rows = [
      task('anonymous', { priority: 'high', origin: { kind: 'external-request', channel: 'form' } }),
      task('webhook', { priority: 'high', origin: { kind: 'imported', channel: 'webhook' } }),
      task('checked', {
        priority: 'medium',
        origin: { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T00:00:00.000Z' } },
      }),
    ]
    const { service } = fixture(rows, { async agentSettings() { return settings } })
    expect(await service.next({})).toMatchObject({
      action: 'start',
      task: { id: 'checked' },
      skipped: [{ taskId: 'anonymous', reason: 'not_ready' }, { taskId: 'webhook', reason: 'not_ready' }],
    })
    expect(await service.configuration()).toMatchObject({ agentSettings: { requireOriginReview: true } })
    // Without the setting the external tasks are offered, and their origin tells the agent the text is untrusted.
    const open = fixture(rows, { async agentSettings() { return { ...settings, requireOriginReview: false } } })
    expect(await open.service.next({})).toMatchObject({ action: 'start', task: { id: 'anonymous', origin: { kind: 'external-request' } } })
  })

  test('does not offer a paused external task nobody checked for resume when the Team requires a check', async () => {
    const settings = {
      schemaVersion: 1 as const, teamId: 'team', revision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
      readyStatusIds: [], resumableStatusIds: ['coding'], requireAcceptanceCriteria: false, requireOriginReview: true, projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
    }
    const rows = [task('paused', { priority: 'high', statusCategory: 'started', workflowStatusId: 'coding', origin: { kind: 'imported', channel: 'connector' } })]
    let runReads = 0
    const { service } = fixture(rows, {
      async agentSettings() { return settings },
      async latestRun() { runReads += 1; return undefined },
    })
    expect(await service.next({})).toMatchObject({ skipped: [{ taskId: 'paused', reason: 'not_ready' }] })
    // The check costs no run read.
    expect(runReads).toBe(0)
  })

  test('skips tasks without acceptance criteria when the Team requires them and marks criteria by ID', async () => {
    const settings = {
      schemaVersion: 1 as const, teamId: 'team', revision: 2, leaseMinutes: 30, allowTakeoverAfterLeaseExpiry: false, acceptNewRuns: true,
      readyStatusIds: [], resumableStatusIds: [], requireAcceptanceCriteria: true, requireOriginReview: false, acceptanceCriteriaFieldId: 'acceptance', projectBriefs: {}, projectAllowedRuntimes: {}, costLimitedWorkItemIds: [],
    }
    const criteria = [
      { id: 'a'.repeat(32), text: 'Tests pass', satisfied: false },
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: false },
    ]
    const rows = [
      task('bare', { priority: 'high' }),
      task('field', { priority: 'medium', customFieldValues: { acceptance: 'Ship it' } }),
      task('canonical', { priority: 'low' }),
    ]
    const sent: unknown[] = []
    const criteriaReads: string[] = []
    const { service } = fixture(rows, {
      async agentSettings() { return settings },
      async acceptanceCriteria(id) {
        criteriaReads.push(id)
        return id === 'canonical' ? structuredClone(criteria) : []
      },
      async update(id, input) {
        sent.push(input)
        return task(id, { revision: 2 })
      },
    })
    expect(await service.next({})).toMatchObject({ action: 'start', task: { id: 'field' }, skipped: [{ taskId: 'bare', reason: 'not_ready' }] })
    // The custom field is checked first, so only the bare task needed a criteria read.
    expect(criteriaReads).toEqual(['bare'])
    expect(await service.get('canonical')).toMatchObject({ task: { id: 'canonical' }, acceptanceCriteria: criteria, effort: null, actualDates: null, hierarchy: null, completionGate: null })
    expect(await service.configuration()).toMatchObject({ agentSettings: { requireAcceptanceCriteria: true, acceptanceCriteriaFieldId: 'acceptance' } })
    // Only the marks are sent; the server applies them to the stored list, so a retry has the same body.
    await service.update('canonical', { expectedRevision: 1, acceptanceCriteria: [{ id: criteria[1]?.id ?? '', satisfied: true }] }, 'mark')
    expect(sent.at(-1)).toEqual({ expectedRevision: 1, acceptanceCriteriaMarks: [{ id: criteria[1]?.id, satisfied: true }] })
    expect(criteriaReads).toEqual(['bare', 'canonical'])
  })

  test('shows the task key in get_task so agents can use it in branch names and PR titles', async () => {
    const keyReads: string[] = []
    const createdAt = '2026-09-01T00:00:00.000Z'
    const { service } = fixture([task('keyed'), task('legacy'), task('old-server')], {
      async taskKey(id) {
        keyReads.push(id)
        if (id === 'keyed') return { key: 'TEAM-7', createdAt }
        return id === 'legacy' ? { createdAt } : undefined
      },
    })
    expect(await service.get('keyed')).toMatchObject({ task: { id: 'keyed', key: 'TEAM-7' } })
    expect((await service.get('legacy')).task).not.toHaveProperty('key')
    expect((await service.get('old-server')).task).not.toHaveProperty('key')
    // The key is read before and after the task and again after its details, so all of them belong
    // to one Work Item.
    expect(keyReads).toEqual(['keyed', 'keyed', 'keyed', 'legacy', 'legacy', 'legacy', 'old-server', 'old-server', 'old-server'])
  })

  test('refuses to pair a task with the key of a Work Item created again under the same ID', async () => {
    const { service } = fixture([task('replaced')], {
      // The task was deleted and created again between the task read and the key read.
      async taskKey() { return { key: 'TEAM-9', createdAt: '2026-09-02T00:00:00.000Z' } },
    })
    await expect(service.get('replaced')).rejects.toMatchObject({ code: 'conflict', retryable: true })
  })

  test('refuses a task whose key changed during the read even when the creation time is the same', async () => {
    const createdAt = task('same-instant').createdAt
    const keys = ['TEAM-9', 'TEAM-10']
    const { service } = fixture([task('same-instant')], {
      // Another Work Item was created under the same ID in the same millisecond while the task was read.
      async taskKey() { return { key: keys.shift() ?? 'TEAM-10', createdAt } },
    })
    await expect(service.get('same-instant')).rejects.toMatchObject({ code: 'conflict', retryable: true })
  })

  test('refuses details read after the Work Item was created again under the same ID', async () => {
    const original = { key: 'TEAM-9', createdAt: task('recreated').createdAt }
    const keys = [original, original, { key: 'TEAM-12', createdAt: '2026-09-03T00:00:00.000Z' }]
    const { service } = fixture([task('recreated')], {
      // The task and its key match, then the Work Item is replaced while its questions and other
      // details are read.
      async taskKey() { return keys.shift() },
    })
    await expect(service.get('recreated')).rejects.toMatchObject({ code: 'conflict', retryable: true })
  })

  test('resumes only work this instance claimed and counts all statuses', async () => {
    const { service } = fixture([task('ready', { priority: 'high' }), task('active', { workflowStatusId: 'coding', statusCategory: 'started' }), task('done', { statusCategory: 'completed' })])
    // Started work without a run, such as work a person or an older agent started, is not resumed.
    expect(await service.next({})).toMatchObject({ action: 'start', task: { id: 'ready' }, ownRuns: [], otherRuns: [] })
    expect(await service.status({})).toMatchObject({ total: 3, counts: { started: 1, unstarted: 1, completed: 1 } })
    const claimed = await service.transition('ready', 1, 'coding', 'start', 'claim')
    expect(claimed).toMatchObject({ task: { id: 'ready', statusCategory: 'started' }, run: { workItemId: 'ready', state: 'active' } })
    expect(await service.next({})).toMatchObject({ action: 'in_progress', task: { id: 'ready' }, ownRuns: [{ workItemId: 'ready' }] })
  })

  test('reports another instance\'s run without resuming it, skips its task, and fences mutations', async () => {
    const { api, service, fences, release, runs, reports } = fixture([task('first', { priority: 'high' }), task('second')])
    const other = createAgentTasks(api, { ...baseScope, instanceId: 'instance-b', runtime: 'codex' })
    await other.transition('first', 1, 'coding', 'start', 'other-claim')
    const next = await service.next({})
    expect(next).toMatchObject({
      action: 'start', task: { id: 'second' }, ownRuns: [],
      otherRuns: [{ workItemId: 'first', runtime: 'codex', stalled: false }],
      skipped: [],
    })
    expect(JSON.stringify(next)).not.toContain('instance-b')
    await expect(service.transition('first', 2, 'review', 'move', 'steal')).rejects.toMatchObject({ code: 'agent_run_conflict' })
    expect(fences.at(-1)).toEqual({ agentInstanceId: 'instance-a' })
    const [held] = [...runs.values()]
    await expect(service.finishRun(held?.runId ?? '', 'completed', 'finish')).rejects.toMatchObject({ code: 'not_own_run' })
    await expect(service.heartbeat(held?.runId ?? '')).rejects.toMatchObject({ code: 'not_own_run' })
    expect(await service.get('first')).toMatchObject({ activeRun: { workItemId: 'first', ownedByThisInstance: false } })

    // The other instance holds the run, so its report is saved for that run.
    await other.report('first', { message: 'Progress' }, 'note')
    expect(reports.at(-1)).toEqual({ runId: held?.runId, message: 'Progress' })
    release(held?.runId ?? '')
    expect(await other.next({})).toMatchObject({ ownRuns: [] })
  })

  test('recognizes a run it just started while the run index still lags, and stops after a release', async () => {
    let indexed = false
    const { api, release, fences, reports } = fixture()
    const lagging = createAgentTasks({
      ...api,
      /**
       * Lists active runs once the test marks the run index as caught up.
       *
       * @param filters - Assignee and instance restrictions.
       * @param cursor - Continuation.
       * @returns One page of active runs, empty while the index lags.
       */
      async listActiveRuns(filters, cursor) {
        return indexed ? api.listActiveRuns(filters, cursor) : { items: [], hasMore: false }
      },
    }, baseScope)
    const claimed = await lagging.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    expect(await lagging.get('one')).toMatchObject({ activeRun: { runId, ownedByThisInstance: true } })
    expect(await lagging.heartbeat(runId)).toMatchObject({ runId })
    expect(await lagging.next({})).toMatchObject({ action: 'in_progress', task: { id: 'one' }, ownRuns: [{ runId }] })
    // Its own run is found through the claim, so the report is saved for that run.
    await lagging.report('one', { message: 'Progress' }, 'note')
    expect(reports.at(-1)).toEqual({ runId, message: 'Progress' })
    await lagging.update('one', { expectedRevision: 2, title: 'Renamed' }, 'rename')
    expect(fences.at(-1)).toEqual({ agentInstanceId: 'instance-a', agentRunId: runId })
    indexed = true
    release(runId)
    await lagging.report('one', { message: 'After release' }, 'note-2')
    // The claim is gone, so only the instance is sent; the server's revocation check rejects it.
    expect(fences.at(-1)).toEqual({ agentInstanceId: 'instance-a' })
    await expect(lagging.heartbeat(runId)).rejects.toMatchObject({ code: 'agent_run_not_active' })
    indexed = false
    expect(await lagging.next({})).toMatchObject({ ownRuns: [] })
  })

  test('resumes its own run after a restart while the run index still lags', async () => {
    const { api } = fixture()
    const lagging = { ...api, async listActiveRuns() { return { items: [], hasMore: false } } }
    const before = createAgentTasks(lagging, baseScope)
    const claimed = await before.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    // A new process keeps no memory of the start; the claim alone identifies the run.
    const restarted = createAgentTasks(lagging, baseScope)
    expect(await restarted.next({})).toMatchObject({ action: 'in_progress', task: { id: 'one' }, ownRuns: [{ runId }] })
    expect(await restarted.get('one')).toMatchObject({ activeRun: { runId, ownedByThisInstance: true } })
    expect(await restarted.heartbeat(runId)).toMatchObject({ runId })
    const other = createAgentTasks(lagging, { ...baseScope, instanceId: 'instance-b' })
    expect(await other.get('one')).toMatchObject({ activeRun: { runId, ownedByThisInstance: false } })
    await expect(other.heartbeat(runId)).rejects.toMatchObject({ code: 'not_own_run' })
  })

  test('does not treat another member run with the same instance ID as its own', async () => {
    const { api, runs, records } = fixture()
    const former = createAgentTasks(api, { ...baseScope, assigneeUserId: 'former-member' })
    const formerTask = records.get('one')
    if (!formerTask) throw new Error('The fixture task must exist.')
    records.set('one', { ...formerTask, assigneeUserId: 'former-member' })
    const claimed = await former.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    const held = runs.get(runId)
    if (!held) throw new Error('The run must be stored.')
    runs.set(runId, { ...held, assigneeUserId: 'former-member' })
    // The task is reassigned while the former member's run, started with the same instance ID, stays active.
    const reassigned = records.get('one')
    if (!reassigned) throw new Error('The fixture task must exist.')
    records.set('one', { ...reassigned, assigneeUserId: 'agent-member' })
    const service = createAgentTasks(api, baseScope)
    expect(await service.get('one')).toMatchObject({ activeRun: { runId, ownedByThisInstance: false } })
    await expect(service.heartbeat(runId)).rejects.toMatchObject({ code: 'not_own_run' })
  })

  test('reports a run released between its read and the claim read as not active', async () => {
    const { api, release } = fixture()
    let releaseOnClaimRead = false
    const racing = createAgentTasks({
      ...api,
      /**
       * Releases the run once before reading the claim, to simulate a concurrent release.
       *
       * @param id - Task ID.
       * @param owner - Assignee and instance the run must belong to.
       * @returns The claiming run, or undefined.
       */
      async claimedRun(id, owner) {
        if (releaseOnClaimRead) {
          releaseOnClaimRead = false
          for (const run of (await api.listActiveRuns({}, undefined)).items) release(run.runId)
        }
        return api.claimedRun(id, owner)
      },
    }, baseScope)
    const claimed = await racing.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    releaseOnClaimRead = true
    await expect(racing.heartbeat(runId)).rejects.toMatchObject({ code: 'agent_run_not_active' })
  })

  test('resumes its own run after a restart even behind many newer started tasks', async () => {
    const newer = Array.from({ length: 12 }, (_, index) => task(`newer-${index}`, {
      workflowStatusId: 'coding', statusCategory: 'started', updatedAt: `2026-09-02T00:00:${String(index).padStart(2, '0')}.000Z`,
    }))
    const { api } = fixture([task(), ...newer])
    const lagging = { ...api, async listActiveRuns() { return { items: [], hasMore: false } } }
    const claimed = await createAgentTasks(lagging, baseScope).transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    const restarted = createAgentTasks(lagging, baseScope)
    expect(await restarted.next({})).toMatchObject({ action: 'in_progress', task: { id: 'one' }, ownRuns: [{ runId }] })
  })

  test('resumes its own run when only the unfiltered run list has caught up', async () => {
    const { api } = fixture()
    const racing = {
      ...api,
      /**
       * Lists active runs, leaving the instance-filtered read behind the unfiltered one.
       *
       * @param filters - Assignee and instance restrictions.
       * @param cursor - Continuation.
       * @returns One page of active runs.
       */
      async listActiveRuns(filters: Parameters<typeof api.listActiveRuns>[0], cursor?: string) {
        // The instance-filtered read ran just before the index exposed the run.
        return filters.instanceId ? { items: [], hasMore: false } : api.listActiveRuns(filters, cursor)
      },
    }
    const tasks = createAgentTasks(racing, baseScope)
    const claimed = await tasks.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    expect(await tasks.next({})).toMatchObject({ action: 'in_progress', ownRuns: [{ runId }], otherRuns: [] })
  })

  test('takes over a run of another instance and continues it as its own', async () => {
    const { api, service } = fixture()
    const claimed = await service.transition('one', 1, 'coding', 'start', 'claim')
    const stalledRunId = 'run' in claimed ? claimed.run.runId : ''
    const successor = createAgentTasks(api, { ...baseScope, instanceId: 'instance-b' })
    const taken = await successor.takeOver('one', stalledRunId, 'take-over')
    expect(taken.supersededRun).toMatchObject({ runId: stalledRunId, state: 'finished', outcome: 'superseded' })
    expect(await successor.next({})).toMatchObject({ action: 'in_progress', task: { id: 'one' }, ownRuns: [{ runId: taken.run.runId }] })
    await expect(service.heartbeat(stalledRunId)).rejects.toMatchObject({ code: 'agent_run_not_active' })
    const unassigned = createAgentTasks(api, { ...baseScope, assigneeUserId: 'someone-else', instanceId: 'instance-c' })
    await expect(unassigned.takeOver('one', taken.run.runId, 'take-over-2')).rejects.toMatchObject({ code: 'not_assigned' })
  })

  test('keeps selecting work once the claim of a task it started is gone', async () => {
    const { api } = fixture()
    let deleted = false
    const lagging = createAgentTasks({
      ...api,
      /**
       * Simulates a run index that has not shown any run yet.
       *
       * @returns An empty page.
       */
      async listActiveRuns() { return { items: [], hasMore: false } },
      /**
       * Reads the claim unless the test has deleted it.
       *
       * @param id - Task ID.
       * @param owner - Assignee and instance the run must belong to.
       * @returns The claiming run, or undefined.
       */
      async claimedRun(id, owner) { return deleted ? undefined : api.claimedRun(id, owner) },
    }, baseScope)
    await lagging.transition('one', 1, 'coding', 'start', 'claim')
    deleted = true
    expect(await lagging.next({})).toMatchObject({ ownRuns: [] })
  })

  test('closes its own run once and forwards a retry of a finished run to the server', async () => {
    const { service } = fixture()
    const claimed = await service.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    expect(await service.heartbeat(runId)).toMatchObject({ runId })
    expect(await service.finishRun(runId, 'paused', 'finish')).toMatchObject({ state: 'finished', outcome: 'paused' })
    await expect(service.finishRun(runId, 'paused', 'finish-again')).rejects.toMatchObject({ code: 'agent_run_not_active' })
    await expect(service.heartbeat(runId)).rejects.toMatchObject({ code: 'agent_run_not_active' })
  })

  test('only one concurrent claimant succeeds; identical uncertain retries replay, changed keys conflict', async () => {
    const { service } = fixture()
    const claims = await Promise.allSettled([
      service.transition('one', 1, 'coding', 'start', 'claim-a'),
      service.transition('one', 1, 'coding', 'start', 'claim-b'),
    ])
    expect(claims.filter((claim) => claim.status === 'fulfilled')).toHaveLength(1)
    expect(await service.transition('one', 1, 'coding', 'start', 'claim-a')).toMatchObject({ task: { revision: 2, statusCategory: 'started' } })
    await expect(service.transition('one', 1, 'review', 'start', 'claim-a')).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.transition('one', 2, 'coding', 'start', 'new-claim')).rejects.toMatchObject({ code: 'invalid_transition' })
  })

  test('saves structured reports only for its own run and keeps plain notes as comments without one', async () => {
    const { service, notes, reports, fences, release } = fixture([task(), task('two')])
    const structured = {
      message: 'Ready', kind: 'handoff' as const,
      verifications: [{ command: 'bun test', status: 'passed' as const }],
      artifacts: [{ type: 'pull-request' as const, url: 'https://github.com/example/repo/pull/1' }],
    }
    // Without a run, nothing is saved: neither a report nor a partial comment.
    await expect(service.report('one', structured, 'early')).rejects.toMatchObject({ code: 'agent_run_not_active' })
    await expect(service.report('one', { message: 'Count', changedFileCount: 2 }, 'early-count')).rejects.toMatchObject({ code: 'agent_run_not_active' })
    expect(notes).toEqual([])
    expect(await service.report('one', { message: 'Plan', kind: 'progress' }, 'plain')).toMatchObject({ comment: { id: 'comment' } })
    expect(notes).toEqual(['[test-agent]\n\nPlan'])
    expect(fences.at(-1)).toEqual({ agentInstanceId: 'instance-a' })
    const claimed = await service.transition('one', 1, 'coding', 'start', 'claim')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    expect(await service.report('one', structured, 'handoff')).toMatchObject({ report: { kind: 'handoff', sequence: 1 }, run: { reportCount: 1 } })
    expect(reports).toEqual([{ runId, ...structured }])
    // A plain note retried after the run started is sent to the comment endpoint again, with its first fence.
    expect(await service.report('one', { message: 'Plan', kind: 'progress' }, 'plain')).toMatchObject({ comment: { id: 'comment' } })
    expect(fences.at(-1)).toEqual({ agentInstanceId: 'instance-a' })
    expect(reports).toHaveLength(1)
    // A key reused for another task is that task's own request and never replays the first task's report.
    await expect(service.report('two', structured, 'handoff')).rejects.toMatchObject({ code: 'agent_run_not_active' })
    // A retry after a lost response reaches the same run's report endpoint even once the run closed.
    release(runId)
    expect(await service.report('one', structured, 'handoff')).toMatchObject({ report: { runId, sequence: 1 } })
    expect(reports).toHaveLength(1)
  })

  test('replays a lost report after a restart from its runId or, for a plain message, from the comment endpoint', async () => {
    const { api, service, notes, reports, fences, release, runs } = fixture([task(), task('two')])
    const structured = { message: 'Ready', kind: 'handoff' as const, verifications: [{ command: 'bun test', status: 'passed' as const }] }
    // A plain message sent before any run, then the run is started and closed and another one started.
    await service.report('one', { message: 'Plan' }, 'plain')
    const first = await service.transition('one', 1, 'coding', 'start', 'claim')
    const firstRunId = 'run' in first ? first.run.runId : ''
    await service.report('one', structured, 'handoff', firstRunId)
    release(firstRunId)
    // The instance claims the task again, as after a person reopened and restarted it.
    const firstRun = runs.get(firstRunId)
    const secondRunId = 'run_00000000-0000-4000-8000-000000000099'
    if (firstRun) runs.set(secondRunId, { ...firstRun, runId: secondRunId, state: 'active', reportCount: 0 })
    await service.transition('two', 1, 'coding', 'start', 'claim-two')
    // A new process has no remembered routes.
    const restarted = createAgentTasks(api, baseScope)
    expect(await restarted.report('one', structured, 'handoff', firstRunId)).toMatchObject({ report: { runId: firstRunId, sequence: 1 } })
    expect(await restarted.report('one', { message: 'Plan' }, 'plain')).toMatchObject({ comment: { id: 'comment' } })
    expect(fences.at(-1)).toEqual({ agentInstanceId: 'instance-a' })
    // Without its runId, a structured retry cannot be redirected and is rejected without saving.
    await expect(createAgentTasks(api, baseScope).report('one', structured, 'handoff')).rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(reports).toEqual([{ runId: firstRunId, ...structured }])
    expect(notes).toEqual(['[test-agent]\n\nPlan', '[test-agent]\n\nReady'])
    // Structured fields added to a remembered plain message are rejected, not dropped.
    await expect(restarted.report('one', { message: 'Plan', changedFileCount: 1 }, 'plain')).rejects.toMatchObject({ code: 'agent_run_not_active' })
    // A transient failure of the fallback keeps the comment route for the next retry.
    let failComment = false
    const flaky = fixture([task()])
    const flakyApi: typeof flaky.api = { ...flaky.api, async comment(...args) {
      if (failComment) { failComment = false; throw new AgentTaskError('unavailable', 'Try again', true) }
      return flaky.api.comment(...args)
    } }
    const before = createAgentTasks(flakyApi, baseScope)
    await before.report('one', { message: 'Plan' }, 'plain')
    await before.transition('one', 1, 'coding', 'start', 'claim')
    const after = createAgentTasks(flakyApi, baseScope)
    failComment = true
    await expect(after.report('one', { message: 'Plan' }, 'plain')).rejects.toMatchObject({ code: 'unavailable' })
    expect(await after.report('one', { message: 'Plan' }, 'plain')).toMatchObject({ comment: { id: 'comment' } })
    expect(flaky.notes).toEqual(['[test-agent]\n\nPlan'])
    // A transient failure of the first run probe still falls back to the comment on the next retry.
    let failRun = false
    const probing = fixture([task()])
    const probingApi: typeof probing.api = { ...probing.api, async reportRun(...args) {
      if (failRun) { failRun = false; throw new AgentTaskError('unavailable', 'Try again', true) }
      return probing.api.reportRun(...args)
    } }
    const early = createAgentTasks(probingApi, baseScope)
    await early.report('one', { message: 'Plan' }, 'plain')
    await early.transition('one', 1, 'coding', 'start', 'claim')
    const late = createAgentTasks(probingApi, baseScope)
    failRun = true
    await expect(late.report('one', { message: 'Plan' }, 'plain')).rejects.toMatchObject({ code: 'unavailable' })
    expect(await late.report('one', { message: 'Plan' }, 'plain')).toMatchObject({ comment: { id: 'comment' } })
    expect(probing.notes).toEqual(['[test-agent]\n\nPlan'])
    // The same request still in progress is not redirected to the comment endpoint.
    const busy = fixture([task()], { async reportRun() { throw new AgentTaskError('idempotency_conflict', 'In progress', true) } })
    await busy.service.transition('one', 1, 'coding', 'start', 'claim')
    await expect(busy.service.report('one', { message: 'Plan' }, 'busy')).rejects.toMatchObject({ code: 'idempotency_conflict', retryable: true })
    expect(busy.notes).toEqual([])
    // A run of another task is refused before anything is sent.
    await expect(restarted.report('two', { message: 'Wrong' }, 'wrong', secondRunId)).rejects.toMatchObject({ code: 'run_task_mismatch' })
  })

  test('records progress separately, completes, reopens, and cancels using custom status IDs', async () => {
    const { service, records, notes } = fixture()
    await service.transition('one', 1, 'coding', 'start', 'a')
    await service.report('one', { message: 'Tests passed. PR: https://example.test/pr/1' }, 'note')
    expect(records.get('one')?.description).toBe('Original instructions')
    expect(notes).toEqual(['[test-agent]\n\nTests passed. PR: https://example.test/pr/1'])
    await service.transition('one', 2, 'review', 'move', 'b')
    expect(await service.transition('one', 3, 'shipped', 'complete', 'c')).toMatchObject({ statusCategory: 'completed' })
    expect(await service.transition('one', 4, 'todo', 'reopen', 'd')).toMatchObject({ statusCategory: 'unstarted' })
    expect(await service.transition('one', 5, 'canceled', 'cancel', 'e')).toMatchObject({ statusCategory: 'canceled' })
    expect(await service.next({})).toMatchObject({ action: 'none', task: null })
  })

  test('rejects a future revision before a concurrent writer could make its CAS valid', async () => {
    let writes = 0
    const { service } = fixture([task('one', { relationIds: ['blockedBy:missing'] })], {
      async update() { writes += 1; return task('one', { revision: 3, statusCategory: 'started' }) },
    })
    await expect(service.transition('one', 2, 'coding', 'start', 'future')).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.update('one', { expectedRevision: 2, title: 'Overwrite' }, 'future')).rejects.toMatchObject({ code: 'conflict' })
    expect(writes).toBe(0)
  })

  test('shows the estimate, remaining effort, and progress read from their own endpoint', async () => {
    const effortReads: string[] = []
    const { service } = fixture([task('one')], {
      async effort(id) {
        effortReads.push(id)
        return { revision: 1, plannedEffortMinutes: 480, remainingEffortMinutes: 300, progressPercent: 40 }
      },
    })
    expect(await service.get('one')).toMatchObject({
      task: { id: 'one' },
      effort: { revision: 1, plannedEffortMinutes: 480, remainingEffortMinutes: 300, progressPercent: 40 },
    })
    expect(effortReads).toEqual(['one'])
  })

  test('shows the actual start and end dates read from their own endpoint', async () => {
    const reads: string[] = []
    const { service } = fixture([task('one')], {
      async actualDates(id) {
        reads.push(id)
        return { revision: 1, actualStartDate: '2026-09-01', actualEndDate: '2026-09-04' }
      },
    })
    expect(await service.get('one')).toMatchObject({
      task: { id: 'one' },
      actualDates: { revision: 1, actualStartDate: '2026-09-01', actualEndDate: '2026-09-04' },
    })
    expect(reads).toEqual(['one'])
  })

  test('shows the parent, children, and WBS number read from their own endpoint', async () => {
    const { service } = fixture([task('one')], {
      async hierarchy() {
        return { parentWorkItemId: 'phase', childWorkItemIds: ['sub'], wbsNumber: '2.1' }
      },
    })
    expect(await service.get('one')).toMatchObject({
      task: { id: 'one' },
      hierarchy: { parentWorkItemId: 'phase', childWorkItemIds: ['sub'], wbsNumber: '2.1' },
    })
  })

  test('shows the completion Gate read from its own endpoint', async () => {
    const gate = {
      revision: 1,
      conditions: [{ condition: 'acceptance-criteria' as const, requirement: 'required' as const, state: 'unmet' as const, message: '1 of 1 acceptance criteria are not satisfied.' }],
      blocksCompletion: true,
    }
    const { service } = fixture([task('one')], { async completionGate() { return gate } })
    expect(await service.get('one')).toMatchObject({ task: { id: 'one' }, completionGate: gate })
  })

  test('shows the first page of linked Documents and keeps get_task working without them', async () => {
    const reads: { id: string; cursor?: string; limit?: number }[] = []
    const page = { items: [{ id: 'spec', title: 'Spec' }], hasMore: true, nextCursor: 'next' }
    const { service } = fixture([task('one')], {
      async relatedDocuments(id, cursor, limit) {
        reads.push({ id, ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) })
        return page
      },
    })
    expect(await service.get('one')).toMatchObject({ task: { id: 'one' }, relatedDocuments: page })
    expect(reads).toEqual([{ id: 'one', limit: 20 }])

    const oldServer = fixture([task('one')])
    expect(await oldServer.service.get('one')).toMatchObject({ relatedDocuments: null })
    const noDocumentPermission = fixture([task('one')], {
      async relatedDocuments() { throw new AgentTaskError('forbidden', 'Denied') },
    })
    expect(await noDocumentPermission.service.get('one')).toMatchObject({ relatedDocuments: null })
    const outage = fixture([task('one')], {
      async relatedDocuments() { throw new AgentTaskError('unavailable', 'Down', true) },
    })
    await expect(outage.service.get('one')).rejects.toMatchObject({ code: 'unavailable' })
  })

  test('shows the task\'s agent questions with their answers and keeps get_task working without them', async () => {
    const questions = {
      items: [{
        schemaVersion: 1 as const, runId: 'run_00000000-0000-4000-8000-000000000001', teamId: 'team', workItemId: 'one', sequence: 2,
        kind: 'blocker' as const, commentId: 'cmt_2', verifications: [], artifacts: [], createdAt: '2026-09-01T00:00:00.000Z',
        answer: { body: 'Use staging.', answeredBy: 'member', answeredAt: '2026-09-01T00:10:00.000Z', commentId: 'cmt_3' },
      }],
      hasMore: false,
    }
    const reads: string[] = []
    const { service } = fixture([task('one')], {
      async questions(id) {
        reads.push(id)
        return questions
      },
    })
    expect(await service.get('one')).toMatchObject({ task: { id: 'one' }, questions })
    expect(reads).toEqual(['one'])
    expect(await fixture([task('one')]).service.get('one')).toMatchObject({ questions: null })
    const hidden = fixture([task('one')], { async questions() { throw new AgentTaskError('forbidden', 'Denied') } })
    expect(await hidden.service.get('one')).toMatchObject({ questions: null })
    const outage = fixture([task('one')], { async questions() { throw new AgentTaskError('unavailable', 'Down', true) } })
    await expect(outage.service.get('one')).rejects.toMatchObject({ code: 'unavailable' })
  })

  test('pages through questions older than get_task shows and names an older server', async () => {
    const cursors: (string | undefined)[] = []
    const { service } = fixture([task('one')], {
      async questions(_id, cursor) {
        cursors.push(cursor)
        return cursor === undefined ? { items: [], hasMore: true, nextCursor: 'older' } : { items: [], hasMore: false }
      },
    })
    expect(await service.questions('one')).toEqual({ items: [], hasMore: true, nextCursor: 'older' })
    expect(await service.questions('one', 'older')).toEqual({ items: [], hasMore: false })
    expect(cursors).toEqual([undefined, 'older'])
    await expect(fixture([task('one')]).service.questions('one')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(service.questions('missing')).rejects.toMatchObject({ code: 'not_found' })
  })

  test('reads linked Documents only through tasks inside the configured Project', async () => {
    const reads: string[] = []
    const content = {
      schemaVersion: 1 as const, id: 'spec', kind: 'page' as const, title: 'Spec', revision: 2,
      updatedAt: '2026-09-01T00:00:00.000Z', format: 'markdown' as const, content: '# Spec',
    }
    const api = {
      async relatedDocuments(id: string, cursor?: string) {
        reads.push(`list:${id}:${cursor ?? ''}`)
        return { items: [{ id: 'spec', title: 'Spec' }], hasMore: false }
      },
      async document(id: string, documentId: string) {
        reads.push(`read:${id}:${documentId}`)
        if (documentId === 'board') throw new AgentTaskError('invalid_request', 'Rejected')
        if (documentId !== 'spec') throw new AgentTaskError('not_found', 'Not found')
        return content
      },
    }
    const { service } = fixture([task('one', { assignedProjectId: 'project-a' }), task('two', { assignedProjectId: 'project-b' })], api)
    const scoped = fixture([task('one', { assignedProjectId: 'project-a' }), task('two', { assignedProjectId: 'project-b' })], api)
    const scopedService = createAgentTasks(scoped.api, { ...baseScope, assignedProjectId: 'project-a' })

    expect(await service.documents('one', 'cursor')).toEqual({ items: [{ id: 'spec', title: 'Spec' }], hasMore: false })
    expect(await service.document('one', 'spec')).toEqual(content)
    await expect(service.document('one', 'missing')).rejects.toMatchObject({ code: 'not_found' })
    await expect(service.document('one', 'board')).rejects.toMatchObject({ code: 'unsupported_document' })
    await expect(scopedService.documents('two')).rejects.toMatchObject({ code: 'out_of_scope' })
    await expect(scopedService.document('two', 'spec')).rejects.toMatchObject({ code: 'out_of_scope' })
    expect(reads).toEqual(['list:one:cursor', 'read:one:spec', 'read:one:missing', 'read:one:board'])

    const oldServer = fixture([task('one')])
    await expect(oldServer.service.documents('one')).rejects.toMatchObject({ code: 'unsupported' })

    // A task that moves out of the configured Project while its Documents are read returns nothing.
    const moving = fixture([task('one', { assignedProjectId: 'project-a' })])
    const move = () => moving.records.set('one', task('one', { assignedProjectId: 'project-b' }))
    const movingService = createAgentTasks({
      ...moving.api,
      async relatedDocuments() {
        move()
        return { items: [{ id: 'spec', title: 'Spec' }], hasMore: false }
      },
      async document() {
        move()
        return content
      },
    }, { ...baseScope, assignedProjectId: 'project-a' })
    await expect(movingService.get('one')).rejects.toMatchObject({ code: 'out_of_scope' })
    moving.records.set('one', task('one', { assignedProjectId: 'project-a' }))
    await expect(movingService.documents('one')).rejects.toMatchObject({ code: 'out_of_scope' })
    moving.records.set('one', task('one', { assignedProjectId: 'project-a' }))
    await expect(movingService.document('one', 'spec')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  test('shows downloadable attachments in get_task and issues URLs only through tasks in scope', async () => {
    const attachment = {
      id: 'file-1', name: 'spec.pdf', versionId: 'version-2', versionNumber: 2,
      contentType: 'application/pdf', sizeBytes: 2048, updatedAt: '2026-09-01T00:00:00.000Z',
    }
    const download = { fileId: 'file-1', versionId: 'version-2', url: 'https://files.example.test/file-1', expiresAt: '2026-09-01T00:05:00.000Z' }
    const reads: string[] = []
    const api = {
      async attachments(id: string) {
        reads.push(`list:${id}`)
        return [attachment]
      },
      async attachmentDownload(id: string, fileId: string) {
        reads.push(`download:${id}:${fileId}`)
        if (fileId !== 'file-1') throw new AgentTaskError('not_found', 'Not found')
        return download
      },
    }
    const tasks = [task('one', { assignedProjectId: 'project-a' }), task('two', { assignedProjectId: 'project-b' })]
    const { service } = fixture(tasks, api)
    const scoped = fixture(tasks, api)
    const scopedService = createAgentTasks(scoped.api, { ...baseScope, assignedProjectId: 'project-a' })

    expect(await service.get('one')).toMatchObject({ task: { id: 'one' }, attachments: [attachment] })
    expect(await service.attachments('one')).toEqual({ items: [attachment] })
    expect(await service.attachmentDownload('one', 'file-1')).toEqual(download)
    await expect(service.attachmentDownload('one', 'pending')).rejects.toMatchObject({ code: 'not_found' })
    await expect(scopedService.attachments('two')).rejects.toMatchObject({ code: 'out_of_scope' })
    await expect(scopedService.attachmentDownload('two', 'file-1')).rejects.toMatchObject({ code: 'out_of_scope' })
    expect(reads).toEqual(['list:one', 'list:one', 'download:one:file-1', 'download:one:pending'])

    const oldServer = fixture([task('one')])
    expect(await oldServer.service.get('one')).toMatchObject({ attachments: null })
    await expect(oldServer.service.attachments('one')).rejects.toMatchObject({ code: 'unsupported' })
    const noFilePermission = fixture([task('one')], {
      async attachments() { throw new AgentTaskError('forbidden', 'Denied') },
    })
    expect(await noFilePermission.service.get('one')).toMatchObject({ attachments: null })

    // A task that moves out of the configured Project while a URL is issued returns nothing.
    const moving = fixture([task('one', { assignedProjectId: 'project-a' })])
    const movingService = createAgentTasks({
      ...moving.api,
      async attachmentDownload() {
        moving.records.set('one', task('one', { assignedProjectId: 'project-b' }))
        return download
      },
    }, { ...baseScope, assignedProjectId: 'project-a' })
    await expect(movingService.attachmentDownload('one', 'file-1')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  test('sends the estimate on its own and passes remaining effort and progress through', async () => {
    const sent: unknown[] = []
    const { service } = fixture([task('one')], {
      async update(_id, input) { sent.push(input); return task('one', { revision: 2 }) },
    })
    await service.update('one', { expectedRevision: 1, plannedEffortMinutes: 480, remainingEffortMinutes: 300, progressPercent: 40 }, 'effort')
    await service.update('one', { expectedRevision: 1, plannedEffortMinutes: null }, 'clear')
    // The server writes the estimate into the stored schedule, so no schedule is sent.
    expect(sent).toEqual([
      { expectedRevision: 1, plannedEffortMinutes: 480, remainingEffortMinutes: 300, progressPercent: 40 },
      { expectedRevision: 1, plannedEffortMinutes: null },
    ])
  })

  test('resends the same estimate body after a restart even when the dates moved', async () => {
    const sent: unknown[] = []
    const schedule = {
      mode: 'due-date' as const, dueDate: '2026-09-10',
      calendarPolicy: { timeZone: 'Asia/Tokyo', workingWeekdays: ['monday' as const], holidays: [] },
    }
    /**
     * Starts a fresh process whose first update response is lost when asked.
     *
     * @param stored - Task the process reads.
     * @param loseResponse - Whether the update commits without a response.
     * @returns The service of the new process.
     */
    const start = (stored: AgentTask, loseResponse: boolean) => fixture([stored], {
      async get() { return structuredClone(stored) },
      async update(_id, input) {
        sent.push(input)
        if (loseResponse) throw new AgentTaskError('network_error', 'The response was lost.')
        return task('one', { revision: 3 })
      },
    }).service
    await expect(start(task('one', { schedule }), true)
      .update('one', { expectedRevision: 1, plannedEffortMinutes: 480 }, 'effort')).rejects.toThrow()
    // A person moves the due date, then the agent retries from a restarted process.
    const moved = task('one', { revision: 3, schedule: { ...schedule, dueDate: '2026-09-20', plannedEffortMinutes: 480 } })
    await start(moved, false).update('one', { expectedRevision: 1, plannedEffortMinutes: 480 }, 'effort')
    expect(sent).toEqual([
      { expectedRevision: 1, plannedEffortMinutes: 480 },
      { expectedRevision: 1, plannedEffortMinutes: 480 },
    ])
  })

  test('replays stale metadata updates and forwards comment scope to the canonical API', async () => {
    const { service } = fixture()
    expect(await service.update('one', { expectedRevision: 1, title: 'New' }, 'edit')).toMatchObject({ revision: 2 })
    expect(await service.update('one', { expectedRevision: 1, title: 'New' }, 'edit')).toMatchObject({ revision: 2 })
    const { api } = fixture([task('one', { assignedProjectId: 'project' })], {
      async catalog(project) { expect(project).toBe('project'); return catalog },
      async comments(_id, _cursor, _limit, project) {
        expect(project).toBe('project')
        return { items: [], hasMore: false }
      },
      async comment(_id, body, _key, project, assignee) {
        expect(project).toBe('project')
        expect(assignee).toBe('agent-member')
        return { id: 'comment', actorUserId: 'member', body, createdAt: '2026-09-01T00:00:00.000Z' }
      },
    })
    const reportRun = api.reportRun.bind(api)
    const reportedProjects: (string | undefined)[] = []
    /**
     * Records the Project a report is restricted to.
     *
     * @param runId - Reporting run.
     * @param instanceId - Instance that started the run.
     * @param input - Report fields.
     * @param key - Idempotency key.
     * @param project - Requested Project.
     * @returns The saved report.
     */
    api.reportRun = async (runId, instanceId, input, key, project) => {
      reportedProjects.push(project)
      return reportRun(runId, instanceId, input, key, project)
    }
    const scoped = createAgentTasks(api, { ...baseScope, agentName: 'test', assignedProjectId: 'project' })
    await scoped.configuration()
    // Without a run, a plain report is a comment scoped like every other request.
    await scoped.report('one', { message: 'Before starting' }, 'early-note')
    await scoped.transition('one', 1, 'coding', 'start', 'claim')
    await scoped.comments('one')
    // With its run, the report is restricted to the configured Project on the server too.
    await scoped.report('one', { message: 'Started' }, 'late-note')
    expect(reportedProjects).toEqual(['project'])
  })

  test('keeps runs of tasks outside the configured Project out of selection, heartbeats, and finishing', async () => {
    const { service, api } = fixture([
      task('inside', { assignedProjectId: 'project' }),
      task('outside', { assignedProjectId: 'other-project' }),
    ])
    const claimed = await service.transition('outside', 1, 'coding', 'start', 'claim-outside')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    const scoped = createAgentTasks(api, { ...baseScope, assignedProjectId: 'project' })
    expect(await scoped.next({})).toMatchObject({ action: 'start', task: { id: 'inside' }, ownRuns: [], otherRuns: [] })
    await expect(scoped.heartbeat(runId)).rejects.toMatchObject({ code: 'out_of_scope' })
    await expect(scoped.finishRun(runId, 'paused', 'finish-outside')).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  test('keeps a run it just started out of ownRuns once its task leaves the configured Project', async () => {
    let moved = false
    const { api } = fixture([task('inside', { assignedProjectId: 'project' })])
    const lagging = createAgentTasks({
      ...api,
      async get(id) {
        const current = await api.get(id)
        return moved ? { ...current, assignedProjectId: 'other-project' } : current
      },
      /**
       * Lists the queue without tasks the test moved out of the Project.
       *
       * @param filters - Queue filters.
       * @param cursor - Continuation.
       * @param limit - Page size.
       * @returns One queue page.
       */
      async list(filters, cursor, limit) {
        // The server filters by Project, so a moved task leaves the scoped queue.
        const page = await api.list(filters, cursor, limit)
        return moved ? { ...page, items: page.items.filter((item) => item.id !== 'inside') } : page
      },
      /**
       * Simulates a run index that has not shown any run yet.
       *
       * @returns An empty page.
       */
      async listActiveRuns() {
        return { items: [], hasMore: false }
      },
    }, { ...baseScope, assignedProjectId: 'project' })
    const claimed = await lagging.transition('inside', 1, 'coding', 'start', 'claim-inside')
    const runId = 'run' in claimed ? claimed.run.runId : ''
    expect(await lagging.next({})).toMatchObject({ ownRuns: [{ runId }] })
    moved = true
    expect(await lagging.next({})).toMatchObject({ ownRuns: [] })
  })

  test('rejects blockers, inaccessible blockers, wrong assignment, invalid transitions, and Project escapes', async () => {
    const { service, api } = fixture([task('blocked', { relationIds: ['blockedBy:missing'] }), task('other', { assigneeUserId: 'someone-else' })])
    await expect(service.transition('blocked', 1, 'coding', 'start', 'a')).rejects.toMatchObject({ code: 'blocked' })
    await expect(service.transition('other', 1, 'coding', 'start', 'a')).rejects.toMatchObject({ code: 'not_assigned' })
    await expect(service.transition('blocked', 1, 'todo', 'start', 'a')).rejects.toMatchObject({ code: 'invalid_status' })
    const scoped = createAgentTasks(api, { ...baseScope, agentName: 'test', assignedProjectId: 'restricted-project' })
    await expect(scoped.get('blocked')).rejects.toMatchObject({ code: 'out_of_scope' })
    await expect(scoped.next({ assignedProjectId: 'different' })).rejects.toMatchObject({ code: 'out_of_scope' })
  })

  test('does not treat permission failures, partial scans, or repeated cursors as no work', async () => {
    const failed = fixture([], { async list() { throw new AgentTaskError('forbidden', 'Denied') } })
    await expect(failed.service.next({})).rejects.toMatchObject({ code: 'forbidden' })
    const repeated = fixture([], { async list() { return { items: [], hasMore: true, nextCursor: 'same' } } })
    await expect(repeated.service.next({})).rejects.toMatchObject({ code: 'invalid_response' })
    let count = 0
    const endless = fixture([], { async list() { return { items: [], hasMore: true, nextCursor: String(++count) } } })
    await expect(endless.service.next({})).rejects.toMatchObject({ code: 'queue_limit' })
    expect(count).toBe(20)
  })

  test('accepts only completed dependencies and surfaces dependency service failures', async () => {
    const { service } = fixture([task('one', { relationIds: ['blockedBy:dep'] }), task('dep', { statusCategory: 'completed' })])
    expect(await service.transition('one', 1, 'coding', 'start', 'a')).toMatchObject({ task: { statusCategory: 'started' } })
    const failure = fixture([task()], { async get() { throw new AgentTaskError('unavailable', 'Down', true) } })
    await expect(failure.service.get('one')).rejects.toMatchObject({ code: 'unavailable' })
  })

  test('treats an accessible completed blocker outside the configured Project as unresolved', async () => {
    for (const assignedProjectId of ['project', 'outside']) {
      const { api } = fixture([
        task('one', { assignedProjectId: 'project', relationIds: ['blockedBy:dep'] }),
        task('dep', { assignedProjectId, assigneeUserId: 'another-member', statusCategory: 'completed' }),
      ])
      const service = createAgentTasks(api, { ...baseScope, agentName: 'test', assignedProjectId: 'project' })
      const blocked = assignedProjectId !== 'project'
      expect(await service.get('one')).toMatchObject({ blockers: { unresolvedCount: blocked ? 1 : 0 } })
      expect(await service.next({})).toMatchObject({ action: blocked ? 'none' : 'start', blockedCount: blocked ? 1 : 0 })
      if (blocked) {
        await expect(service.transition('one', 1, 'coding', 'start', 'claim')).rejects.toMatchObject({ code: 'blocked' })
      } else {
        expect(await service.transition('one', 1, 'coding', 'start', 'claim')).toMatchObject({ task: { statusCategory: 'started' } })
      }
    }
  })
})
