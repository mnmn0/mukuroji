import {
  DEFAULT_WORK_ITEM_TYPE_ID,
  hasWorkItemAcceptanceCriteria,
  isWorkItemOriginUnreviewed,
  type AgentRunFinishOutcome,
  type AgentRunMutationFence,
  type AgentRunRuntime,
  type PublicProjectCharter,
  type UpdatePublicWorkItemRequest,
  type WorkflowStatusCategory,
} from '@mukuroji/contracts'
import {
  AgentTaskError,
  type AgentDocument,
  type AgentPage,
  type AgentRunRecord,
  type AgentRunReportInput,
  type AgentRunReportResult,
  type AgentSettingsRecord,
  type AgentTask,
  type AgentTaskAttachment,
  type AgentTaskDocument,
  type AgentTaskQuestions,
  type AgentTaskFilters,
  type AgentWorkItemApi,
} from './work-item-api'

/** Metadata changes an agent may make, including marking its task's acceptance criteria met or unmet. */
export type AgentTaskUpdate = Pick<
  UpdatePublicWorkItemRequest,
  | 'expectedRevision' | 'title' | 'description' | 'priority' | 'customFieldValues'
  | 'plannedEffortMinutes' | 'remainingEffortMinutes' | 'progressPercent'
> & {
  /** Criteria to mark met or unmet by ID; criteria not listed keep their state. */
  acceptanceCriteria?: {
    /** ID of a criterion on the task. */
    id: string
    /** Whether the criterion is met. */
    satisfied: boolean
  }[]
}

/** Operator-selected assignment and optional project scope for agent mutations. */
export type AgentTaskScope = {
  /** Existing Workspace member assigned to work performed by this connection. */
  assigneeUserId: string
  /** Optional restriction of all task operations to one Project. */
  assignedProjectId?: string
  /** Human-readable agent label included in progress comments. */
  agentName: string
  /** Client runtime recorded on runs started by this process. */
  runtime: AgentRunRuntime
  /** Stable identifier of this agent instance; the server stores only its hash. */
  instanceId: string
}

/** Summary of a run held by another instance, without identifying that instance. */
export type OtherAgentRun = Pick<AgentRunRecord, 'runId' | 'workItemId' | 'runtime' | 'agentName' | 'startedAt' | 'leaseExpiresAt' | 'stalled'>

/** Creation of the task an agent was handed, which a start is bound to. */
export type HandedTaskGeneration = {
  /** Creation time of the task. */
  createdAt: string
  /** Key of the task, or null for a task without one. */
  key: string | null
  /** For a read, the Project the task was in when handed (null for none); a task moved since is refused. */
  projectId?: string | null
}

/** Why a candidate task was not selected. */
export type SkippedTaskReason = 'blocked' | 'active_run' | 'not_ready' | 'resume_unchecked' | 'runtime_not_allowed' | 'cost_limit_exceeded'

/**
 * Outcomes of a task's newest run that make a started task a resume candidate: the agent paused it,
 * or completed its run and a person sent the task back to work. A failed or released run waits for a
 * person instead.
 */
const resumableOutcomes: ReadonlySet<string> = new Set(['paused', 'completed'])

/**
 * Maximum number of reads (newest runs and blockers) spent looking for a resume candidate. Past it, or
 * when the API rate limits those reads, selection stops offering resumes and goes on to ready work.
 */
const maximumResumeReads = 20

/**
 * Runs reads that may be rate limited, turning a rate limit into undefined so the caller can go on.
 *
 * @param read - Reads to run.
 * @returns The reads' result, or undefined when the API rate limited them.
 */
async function rateLimitedAsUndefined<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof AgentTaskError && error.code === 'rate_limited') return undefined
    throw error
  }
}

/** Maximum number of skipped candidates reported by task selection. */
const maximumSkippedReports = 5

/** Explains the bound on per-candidate reads during task selection. */
const selectionLimitMessage = 'Selection exceeded 100 dependency or acceptance criteria reads. Narrow the queue filter.'

/** Maximum number of active-run pages read before reporting a limit. */
const maximumRunPages = 10

/**
 * Claims read concurrently while recovering runs the eventually consistent run index has not shown yet.
 * Every started task missing from this instance's runs is read, in batches of this size.
 */
const claimReadBatchSize = 10

/**
 * Milliseconds the optional cost limit notice of a report may spend reading, both of its reads together
 * (ADR 0149). The report itself is already saved when they start, so past this the result goes out
 * without the notice instead of holding the agent's save confirmation for reads that only add guidance:
 * a Team with no limit, an older server, or an unrelated read failure would otherwise delay it until each
 * request ends or hits the public API's own 15 second timeout. The notice is best effort either way, and
 * the next report or get_next_task reads the limit again.
 */
const costLimitNoticeTimeoutMs = 3_000

/** Instruction added to a run's report once the run's task reached its AI cost limit (ADR 0149). */
const costLimitNotice = 'This task reached its AI cost limit: no new Agent Run can start on it, and this run is not stopped. ' +
  'Reach a safe stopping point, report a handoff with report_progress (kind handoff), finish this run with finish_run outcome=paused, ' +
  'and tell the user; a manager can raise the limit.'

/** Report idempotency keys this process remembers with the endpoint they were sent to. */
const maximumRememberedReportKeys = 100

/** Endpoint a report was sent to: a run's report endpoint, or the comment endpoint with its fence. */
type ReportRoute =
  | {
      /** Run whose report endpoint received the report. */
      runId: string
      /** Whether the run was chosen as the task's active run rather than named by the caller. */
      implicit: boolean
    }
  | {
      /** Exact fence the plain comment was sent with. */
      fence: AgentRunMutationFence
    }

/** Explicit lifecycle intent; the target status is always selected from current configuration. */
export type AgentTransition = 'start' | 'complete' | 'reopen' | 'cancel' | 'move'

/** Safe read-time dependency result; restricted or missing blockers stay unresolved. */
export type AgentBlockers = {
  /** Number of unfinished, missing, or inaccessible dependency targets. */
  unresolvedCount: number
}

/**
 * Creates coding-agent use cases over the authenticated public API.
 * @param api - Canonical persistence and authorization boundary.
 * @param scope - Operator-selected assignee and optional project restriction.
 * @param noticeTimeoutMs - Milliseconds a report's optional cost limit notice may spend reading.
 * @returns Task selection, lifecycle, progress, and status operations.
 */
export function createAgentTasks(api: AgentWorkItemApi, scope: AgentTaskScope, noticeTimeoutMs = costLimitNoticeTimeoutMs) {
  /**
   * Endpoint each recent report key was sent to, per task. A retry after a lost response must send
   * the same request to replay its receipt, even if a run closed or started in between; a key reused
   * for another task is sent as that task's own request, so the server rejects the reuse. These routes
   * only shortcut retries within this process. After a restart, a report that names its runId reaches
   * that run again, and a plain message that meets a newer run falls back to the comment endpoint.
   */
  const reportRoutesByKey = new Map<string, ReportRoute>()

  /**
   * Adds the cost limit notice to a saved run report when the run's task reached its AI cost limit and
   * the run is still active. A replayed report carries the run as it was when the report was first
   * saved, so the run is read again before the notice asks to finish it. The report is already saved,
   * so an API failure while reading the Team's cost-limited tasks or the run leaves the report without
   * the notice; the next report or get_next_task reads them again.
   *
   * Both reads together are bounded by `noticeTimeoutMs`, measured from the first of them: past it they
   * are given up, which the API port reports as a retryable failure, and the saved report is returned
   * without the notice. The agent's save is confirmed on time whether or not the limit could be read.
   * @param saved - Saved or replayed run report.
   * @returns The report, with `costLimitNotice` when the run's task is cost-limited and the run is active.
   */
  async function withCostLimitNotice(saved: AgentRunReportResult): Promise<AgentRunReportResult & { costLimitNotice?: string }> {
    const lookup = new AbortController()
    const timer = setTimeout(() => lookup.abort(), noticeTimeoutMs)
    try {
      const limited = await api.costLimitedWorkItemIds(lookup.signal).then(
        (workItemIds) => workItemIds.includes(saved.run.workItemId),
        (error: unknown) => {
          if (error instanceof AgentTaskError) return false
          throw error
        },
      )
      if (!limited) return saved
      // A replayed report shows the run as it was when first saved, so a run that cannot be read now
      // gets no notice rather than a stop step that may no longer apply.
      const current = await api.getRun(saved.run.runId, lookup.signal).catch((error: unknown) => {
        if (error instanceof AgentTaskError) return undefined
        throw error
      })
      return current?.state === 'active' ? { ...saved, costLimitNotice } : saved
    } finally {
      // The lookup ended, so no timer outlives the report.
      clearTimeout(timer)
    }
  }

  /**
   * Remembers where a report key was sent, keeping only the most recent keys.
   * @param rememberedKey - Task and idempotency key.
   * @param route - Endpoint the report is sent to.
   */
  function rememberReportRoute(rememberedKey: string, route: ReportRoute): void {
    reportRoutesByKey.delete(rememberedKey)
    reportRoutesByKey.set(rememberedKey, route)
    if (reportRoutesByKey.size > maximumRememberedReportKeys) {
      const oldest = reportRoutesByKey.keys().next().value
      if (oldest !== undefined) reportRoutesByKey.delete(oldest)
    }
  }

  /**
   * Saves a plain report as a labelled task comment.
   * @param id - Task ID.
   * @param input - Report fields; only the message is saved.
   * @param key - Idempotency key of the report.
   * @param fence - Fence the comment is sent with; a retry must reuse the first one.
   * @returns The saved or replayed comment.
   */
  function sendReportComment(id: string, input: AgentRunReportInput, key: string, fence: AgentRunMutationFence) {
    return api.comment(id, `[${scope.agentName}]\n\n${input.message}`, key, scope.assignedProjectId, scope.assigneeUserId, fence)
  }

  /** Verifies the optional process-wide Project restriction. */
  function inScope(task: AgentTask): AgentTask {
    if (scope.assignedProjectId !== undefined && task.assignedProjectId !== scope.assignedProjectId) {
      throw new AgentTaskError('out_of_scope', 'This task is outside the configured Project.')
    }
    return task
  }

  /** Requires current assignment before any agent-owned mutation. */
  async function owned(id: string): Promise<AgentTask> {
    const task = inScope(await api.get(id))
    if (task.assigneeUserId !== scope.assigneeUserId) {
      throw new AgentTaskError('not_assigned', 'Assign this task to the configured Workspace member before using agent mutation tools.')
    }
    return task
  }

  /** Pins Project filtering so tool arguments cannot escape operator configuration. */
  function filters(input: AgentTaskFilters = {}): AgentTaskFilters {
    if (scope.assignedProjectId && input.assignedProjectId && input.assignedProjectId !== scope.assignedProjectId) {
      throw new AgentTaskError('out_of_scope', 'The requested Project differs from the configured Project.')
    }
    return { ...input, ...(scope.assignedProjectId ? { assignedProjectId: scope.assignedProjectId } : {}) }
  }

  /**
   * Checks whether a run's task is inside the optional process-wide Project restriction.
   *
   * @param run - Run to check.
   * @returns True when no Project is configured or the run's task belongs to it.
   */
  async function runInScope(run: AgentRunRecord): Promise<boolean> {
    if (scope.assignedProjectId === undefined) return true
    try {
      inScope(await api.get(run.workItemId))
      return true
    } catch (error) {
      if (error instanceof AgentTaskError && ['not_found', 'forbidden', 'out_of_scope'].includes(error.code)) return false
      throw error
    }
  }

  /**
   * Drops runs whose task is outside the configured Project, reading at most ten tasks at a time.
   *
   * @param runs - Active runs of the assignee.
   * @returns Runs inside the configured Project.
   */
  async function scopedRuns(runs: AgentRunRecord[]): Promise<AgentRunRecord[]> {
    if (scope.assignedProjectId === undefined) return runs
    const kept: AgentRunRecord[] = []
    for (let index = 0; index < runs.length; index += 10) {
      const batch = runs.slice(index, index + 10)
      const inside = await Promise.all(batch.map(runInScope))
      kept.push(...batch.filter((_, position) => inside[position]))
    }
    return kept
  }

  /** Reads every active run of the configured assignee in the configured Project, optionally only this instance's runs. */
  async function activeRuns(onlyThisInstance: boolean): Promise<AgentRunRecord[]> {
    const runs: AgentRunRecord[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < maximumRunPages; page += 1) {
      const result = await api.listActiveRuns({
        assigneeUserId: scope.assigneeUserId,
        ...(onlyThisInstance ? { instanceId: scope.instanceId } : {}),
      }, cursor)
      runs.push(...result.items.filter((run) => run.state === 'active'))
      if (!result.hasMore) return scopedRuns(runs)
      if (!result.nextCursor || cursors.has(result.nextCursor)) {
        throw new AgentTaskError('invalid_response', 'The API returned a missing or repeated run cursor.')
      }
      cursor = result.nextCursor
      cursors.add(cursor)
    }
    throw new AgentTaskError('queue_limit', 'More active runs exist than one selection can read. Ask the user to release finished work.')
  }

  /**
   * Strongly reads the run that claims a task, read from the claim rather than the run index.
   *
   * @param taskId - Task to inspect.
   * @param onlyThisInstance - Returns the run only when this instance started it.
   * @returns The claiming run, or undefined.
   */
  async function claimedRun(taskId: string, onlyThisInstance: boolean): Promise<AgentRunRecord | undefined> {
    // Ownership is the member and instance pair; two members may configure the same instance ID.
    const run = await api.claimedRun(taskId, onlyThisInstance ? { assigneeUserId: scope.assigneeUserId, instanceId: scope.instanceId } : undefined)
    return run?.state === 'active' ? run : undefined
  }

  /**
   * Splits active runs into this instance's runs and other instances' runs.
   *
   * @param startedTasks - Started tasks of the queue whose claims are also read directly when they are
   * missing from this instance's runs, because the run index can miss a run started just before this
   * process restarted, or show it in one of the two concurrent reads but not the other.
   * @returns This instance's runs and summaries of other instances' runs.
   */
  async function runsByOwner(startedTasks: readonly AgentTask[] = []): Promise<{
    /** Runs this instance started. */
    own: AgentRunRecord[]
    /** Runs of other instances of the same assignee. */
    others: OtherAgentRun[]
  }> {
    const [own, all] = await Promise.all([activeRuns(true), activeRuns(false)])
    const ownIds = new Set(own.map((run) => run.runId))
    const ownTaskIds = new Set(own.map((run) => run.workItemId))
    const unconfirmed = startedTasks.filter((task) => !ownTaskIds.has(task.id))
    for (let start = 0; start < unconfirmed.length; start += claimReadBatchSize) {
      const batch = unconfirmed.slice(start, start + claimReadBatchSize)
      for (const run of await Promise.all(batch.map((task) => claimedRun(task.id, true)))) {
        if (!run || ownIds.has(run.runId)) continue
        own.push(run)
        ownIds.add(run.runId)
      }
    }
    return {
      own,
      others: all.filter((run) => !ownIds.has(run.runId)).map((run) => ({
        runId: run.runId, workItemId: run.workItemId, runtime: run.runtime, agentName: run.agentName,
        startedAt: run.startedAt, leaseExpiresAt: run.leaseExpiresAt, stalled: run.stalled,
      })),
    }
  }

  /** Builds the fence sent with every mutation of a task. */
  async function fenceFor(taskId: string): Promise<AgentRunMutationFence> {
    const run = await claimedRun(taskId, true)
    return { agentInstanceId: scope.instanceId, ...(run ? { agentRunId: run.runId } : {}) }
  }

  /** Requires that an active run belongs to this instance before acting on it. */
  async function ownRun(runId: string): Promise<AgentRunRecord | undefined> {
    const run = await api.getRun(runId)
    if (run.state !== 'active') return undefined
    if (!(await runInScope(run))) {
      throw new AgentTaskError('out_of_scope', 'This run belongs to a task outside the configured Project.')
    }
    if ((await claimedRun(run.workItemId, true))?.runId === runId) return run
    // A release, finish, or take over may have closed the run between the two reads.
    if ((await api.getRun(runId)).state !== 'active') return undefined
    throw new AgentTaskError('not_own_run', 'This run belongs to another agent instance. Do not operate on it; ask the user.')
  }

  /** Scans a complete bounded assignment queue; partial scans never masquerade as empty work. */
  async function queue(input: AgentTaskFilters = {}): Promise<AgentTask[]> {
    for (const limit of [50, 10, 2, 1]) {
      try {
        return await queueAtPageSize(input, limit)
      } catch (error) {
        if (!(error instanceof AgentTaskError) || error.code !== 'response_limit' || limit === 1) throw error
        // Cursors bind the page size, so restart the read from the beginning.
      }
    }
    throw new AgentTaskError('response_limit', 'A single task exceeds the response limit.')
  }

  /** Reads at most 1,000 result slots, retaining a stable page size for every cursor. */
  async function queueAtPageSize(input: AgentTaskFilters, limit: number): Promise<AgentTask[]> {
    const tasks = new Map<string, AgentTask>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    const selection = filters({ ...input, assigneeUserId: scope.assigneeUserId })
    for (let pageNumber = 0; pageNumber < 1_000 / limit; pageNumber += 1) {
      const page = await api.list(selection, cursor, limit)
      for (const task of page.items) {
        inScope(task)
        if (task.assigneeUserId !== scope.assigneeUserId) {
          throw new AgentTaskError('invalid_response', 'The API returned a task outside the requested assignment.')
        }
        tasks.set(task.id, task)
      }
      if (!page.hasMore) return [...tasks.values()]
      if (!page.nextCursor || cursors.has(page.nextCursor)) {
        throw new AgentTaskError('invalid_response', 'The API returned a missing or repeated cursor.')
      }
      cursor = page.nextCursor
      cursors.add(cursor)
    }
    throw new AgentTaskError('queue_limit', 'The queue exceeded 1,000 result slots. Narrow the Project or Work Item Type filter and retry.')
  }

  /** Resolves semantic blockers through authorized reads, without leaking inaccessible targets. */
  async function blockers(task: AgentTask): Promise<AgentBlockers> {
    let unresolvedCount = 0
    for (const relation of task.relationIds) {
      if (!relation.startsWith('blockedBy:')) continue
      try {
        const dependency = inScope(await api.get(relation.slice('blockedBy:'.length)))
        if (dependency.statusCategory !== 'completed') unresolvedCount += 1
      } catch (error) {
        if (error instanceof AgentTaskError && ['not_found', 'forbidden', 'out_of_scope'].includes(error.code)) {
          unresolvedCount += 1
        } else throw error
      }
    }
    return { unresolvedCount }
  }

  /**
   * Changes state using the caller's explicit revision, never a silently refreshed revision.
   *
   * @param id - Task ID.
   * @param expectedRevision - Revision the caller read.
   * @param workflowStatusId - Target status.
   * @param action - Transition.
   * @param key - Idempotency key.
   * @param handed - For a start, creation time and key (null without one) of the task the agent was handed.
   * @returns The task, or the started task and its run.
   */
  async function transition(
    id: string, expectedRevision: number, workflowStatusId: string, action: AgentTransition, key: string,
    handed?: HandedTaskGeneration,
  ): Promise<AgentTask | {
    /** Started task. */
    task: AgentTask
    /** Run claimed by this instance. */
    run: AgentRunRecord
  }> {
    const task = await owned(id)
    // The server checks the key too, in the start transaction.
    if (handed !== undefined && task.createdAt !== handed.createdAt) {
      throw new AgentTaskError('conflict', 'This task was created again under the same ID after it was handed off. Do not start it.')
    }
    if (expectedRevision > task.revision) {
      throw new AgentTaskError('conflict', 'The supplied revision has not been observed. Reload the task before choosing a transition.')
    }
    // A stale revision is forwarded unchanged so the API can replay a successful receipt.
    // Without that exact receipt the canonical CAS rejects it, including concurrent starts.
    if (task.revision === expectedRevision) {
      const catalog = await api.catalog(scope.assignedProjectId)
      const type = catalog.workItemTypes.find((item) => item.id === (task.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID))
      const target = type?.workflow.statuses.find((status) => status.id === workflowStatusId)
      const categories: Record<AgentTransition, WorkflowStatusCategory[]> = {
        start: ['started'], complete: ['completed'], reopen: ['backlog', 'unstarted'],
        cancel: ['canceled'], move: ['started'],
      }
      if (!target || !categories[action].includes(target.category)) {
        throw new AgentTaskError('invalid_status', 'Select a status in the requested category from get_configuration.')
      }
      const sources: Record<AgentTransition, WorkflowStatusCategory[]> = {
        start: ['backlog', 'unstarted'], complete: ['started'], reopen: ['completed', 'canceled'],
        cancel: ['backlog', 'unstarted', 'started'], move: ['started'],
      }
      if (!sources[action].includes(task.statusCategory)) {
        if (action === 'start' && task.statusCategory === 'started') {
          const holder = await claimedRun(id, false)
          if (holder && (await claimedRun(id, true))?.runId !== holder.runId) {
            throw new AgentTaskError('agent_run_conflict', 'Another agent instance holds this task. Inspect it with get_task and ask the user before continuing; take it over only when the user asks and its run is stalled.')
          }
          if (!holder) {
            throw new AgentTaskError('invalid_transition', 'The task is already started and no agent holds it. To continue it, call resume_task with its revision instead of start_task.')
          }
        }
        throw new AgentTaskError('invalid_transition', 'The task is not in a state that permits this operation. Reload its current status.')
      }
      if (action === 'start' && (await blockers(task)).unresolvedCount > 0) {
        throw new AgentTaskError('blocked', 'This task has unfinished or inaccessible blockers.')
      }
    }
    if (action === 'start') {
      return api.startRun(id, {
        expectedRevision, workflowStatusId, runtime: scope.runtime, agentName: scope.agentName, instanceId: scope.instanceId,
        ...(handed === undefined ? {} : { expectedCreatedAt: handed.createdAt, expectedKey: handed.key }),
      }, key)
    }
    return api.update(id, { expectedRevision, workflowStatusId }, key, await fenceFor(id))
  }

  return {
    /** Returns configured ownership, Agent settings, the agent brief, the configured Project's charter, and current workflow/field requirements. */
    async configuration() {
      const [catalog, agentSettings, projectCharter] = await Promise.all([
        api.catalog(scope.assignedProjectId),
        api.agentSettings(),
        readConfiguredProjectCharter(),
      ])
      return {
        assigneeUserId: scope.assigneeUserId,
        ...(scope.assignedProjectId ? { assignedProjectId: scope.assignedProjectId } : {}),
        agentName: scope.agentName,
        runtime: scope.runtime,
        agentSettings: {
          leaseMinutes: agentSettings.leaseMinutes,
          allowTakeoverAfterLeaseExpiry: agentSettings.allowTakeoverAfterLeaseExpiry,
          readyStatusIds: agentSettings.readyStatusIds,
          resumableStatusIds: agentSettings.resumableStatusIds,
          requireAcceptanceCriteria: agentSettings.requireAcceptanceCriteria,
          requireOriginReview: agentSettings.requireOriginReview,
          acceptNewRuns: agentSettings.acceptNewRuns,
          ...(agentSettings.acceptanceCriteriaFieldId === undefined ? {} : { acceptanceCriteriaFieldId: agentSettings.acceptanceCriteriaFieldId }),
          // Only the Projects that narrow their runtimes are listed; any other Project allows every runtime.
          projectAllowedRuntimes: agentSettings.projectAllowedRuntimes,
        },
        brief: composeBrief(agentSettings, scope.assignedProjectId),
        projectCharter,
        catalog,
      }
    },
    /**
     * Returns the agent brief for work in one Project: the Team brief followed by the Project brief.
     *
     * @param projectId - Project ID.
     * @returns The brief, or null when neither brief exists.
     */
    async brief(projectId: string) {
      if (scope.assignedProjectId !== undefined && projectId !== scope.assignedProjectId) {
        throw new AgentTaskError('out_of_scope', 'The requested Project differs from the configured Project.')
      }
      return composeBrief(await api.agentSettings(), projectId)
    },
    /** Returns one page, preserving continuation even when no items are returned. */
    async list(input: AgentTaskFilters, cursor?: string, limit?: number) {
      const page = await api.list(filters(input), cursor, limit)
      return { ...page, items: page.items.map(inScope) }
    },
    /**
     * Returns canonical details, acceptance criteria, effort, actual dates, hierarchy, completion Gate, dependency readiness, and the task's active run.
     *
     * @param id - Task ID.
     * @param handed - Creation time, key (null without one), and optionally Project (null without one) of the task the agent was handed; another task under the ID, or the task moved to another Project, is refused before its details are read.
     * @returns The task and its details.
     */
    async get(id: string, handed?: HandedTaskGeneration) {
      // Keys are never reused, so the same key before and after the task read means the task read
      // saw that Work Item, even when another one was created under the same ID at the same instant.
      const before = await api.taskKey(id)
      /**
       * Compares a read of the handed task with the Project it was handed in, before the configured
       * Project scope, so a task moved since fails as conflict rather than out_of_scope.
       *
       * @param read - The task as read.
       * @returns The same read.
       */
      const requireHandedProject = (read: AgentTask) => {
        if (handed?.projectId !== undefined && (read.assignedProjectId ?? null) !== handed.projectId) {
          throw new AgentTaskError('conflict', 'This task was moved to another Project after it was handed off. Do not work on it.')
        }
        return read
      }
      const scoped = inScope(requireHandedProject(await api.get(id)))
      const found = await api.taskKey(id)
      if (found?.key !== before?.key || found?.createdAt !== before?.createdAt || (found && found.createdAt !== scoped.createdAt)) {
        throw new AgentTaskError('conflict', 'The task was replaced while it was read. Read it again.', true)
      }
      const task = found?.key === undefined ? scoped : { ...scoped, key: found.key }
      // A task created again under the handed ID is not the one handed off: none of its text, criteria,
      // Documents, or files reach the agent.
      if (handed !== undefined && (task.createdAt !== handed.createdAt || (task.key ?? null) !== handed.key)) {
        throw new AgentTaskError('conflict', 'This task was created again under the same ID after it was handed off. Do not work on it.')
      }
      // The claim is read directly, so a run started moments ago or before a restart is found.
      const own = await claimedRun(id, true)
      const holder = own ?? await claimedRun(id, false)
      const activeRun = holder ? { ...holder, ownedByThisInstance: own !== undefined } : null
      const [acceptanceCriteria, effort, actualDates, hierarchy, completionGate, relatedDocuments, questions, attachments] = await Promise.all([
        api.acceptanceCriteria(id),
        api.effort(id),
        api.actualDates(id),
        api.hierarchy(id),
        api.completionGate(id),
        readRelatedDocumentsForTask(id),
        readQuestionsForTask(id),
        readAttachmentsForTask(id),
      ])
      // The details are read by ID, so the Work Item may have been deleted and created again under
      // the same ID while they were read. The same key afterwards means they belong to the task read.
      const after = await api.taskKey(id)
      if (after?.key !== found?.key || after?.createdAt !== found?.createdAt) {
        throw new AgentTaskError('conflict', 'The task was replaced while it was read. Read it again.', true)
      }
      // The task may have moved to another Project while its linked Documents, questions, and files were read.
      // A handed task is read again even without details, since a move keeps its key and creation time; a
      // move there and back also advances its revision, so the details are read again in that case.
      if (handed?.projectId !== undefined || (scope.assignedProjectId !== undefined && ((relatedDocuments?.items.length ?? 0) > 0 || (questions?.items.length ?? 0) > 0 || (attachments?.length ?? 0) > 0))) {
        const current = inScope(requireHandedProject(await api.get(id)))
        if (handed?.projectId !== undefined && current.revision !== scoped.revision) {
          throw new AgentTaskError('conflict', 'The task changed while it was read. Read it again.', true)
        }
      }
      return {
        task,
        acceptanceCriteria,
        effort: effort ?? null,
        actualDates: actualDates ?? null,
        hierarchy: hierarchy ?? null,
        completionGate: completionGate ?? null,
        relatedDocuments,
        questions,
        attachments,
        blockers: await blockers(task),
        activeRun,
      }
    },
    /**
     * Reports this instance's active run first, then offers a paused or sent-back started task for
     * resume, then selects ready work; candidates are ordered by priority, deadline, creation time, and ID.
     */
    async next(input: AgentTaskFilters) {
      const [queued, settings] = await Promise.all([queue(input), api.agentSettings()])
      const tasks = queued.sort(compareTasks)
      const readyStatusIds = new Set(settings.readyStatusIds)
      const { own, others } = await runsByOwner(tasks.filter((task) => task.statusCategory === 'started'))
      const claimed = new Set([...own.map((run) => run.workItemId), ...others.map((run) => run.workItemId)])
      const runSummary = { ownRuns: own, otherRuns: others, selectionIsAdvisory: true }
      // A run whose task is no longer started is reported in ownRuns so the agent closes it with finish_run.
      const resumed = own
        .map((run) => tasks.find((task) => task.id === run.workItemId && task.statusCategory === 'started'))
        .find((task) => task !== undefined)
      if (resumed) return { action: 'in_progress', task: resumed, blockedCount: 0, skipped: [], ...runSummary }
      // While the Team does not accept new runs, nothing can be started or resumed.
      if (!settings.acceptNewRuns) return { action: 'none', task: null, blockedCount: 0, skipped: [], acceptingNewRuns: false, ...runSummary }
      const resumableStatusIds = new Set(settings.resumableStatusIds)
      // The server refuses a new run on a task whose AI cost reached its limit (ADR 0149).
      const costLimited = new Set(settings.costLimitedWorkItemIds)
      const skipped: { taskId: string; reason: SkippedTaskReason }[] = []
      /**
       * Records a skipped task while the report stays within its size limit.
       *
       * @param taskId - Skipped task.
       * @param reason - Why the task was skipped.
       */
      const skip = (taskId: string, reason: SkippedTaskReason) => {
        // The one task a stopped resume search did not check is always reported.
        if (skipped.length < maximumSkippedReports || reason === 'resume_unchecked') skipped.push({ taskId, reason })
      }
      /**
       * Tells whether the task's Project lets this instance's runtime start or resume it. A Project
       * that narrows nothing is not listed and allows every runtime (ADR 0137).
       *
       * @param task - Candidate task.
       * @returns Whether a start or resume would pass the Project's agent policy.
       */
      const runtimeAllowed = (task: AgentTask) => {
        const projectId = task.assignedProjectId
        // Only an own entry narrows the runtimes, so a Project ID such as `constructor` never reads an
        // inherited member as its allow list.
        if (projectId === undefined || !Object.hasOwn(settings.projectAllowedRuntimes, projectId)) return true
        return settings.projectAllowedRuntimes[projectId]?.includes(scope.runtime) ?? true
      }
      let blockedCount = 0
      let dependencyReads = 0
      let resumeReads = 0
      // Paused or sent-back work comes before new work, so started tasks are offered for resume first.
      // Only a Team that chose its resumable statuses gets offers: with none chosen, a task paused while
      // it waits for review would be offered straight back, so resume then happens only when asked.
      // The search has its own small read budget and never fails the selection: past the budget, or when
      // the API rate limits it, it stops, reports the first task it did not check as resume_unchecked so
      // the agent can look at that task itself, and ready work is selected.
      for (const task of resumableStatusIds.size > 0 ? tasks : []) {
        if (task.statusCategory !== 'started' || claimed.has(task.id)) continue
        // The server rejects a resume from any other status, so such tasks cost no read and are never
        // offered; tasks waiting for people in an excluded status cannot use up the read budget.
        if (!resumableStatusIds.has(task.workflowStatusId)) continue
        // The server would refuse the resume, so a Project that disallows this runtime costs no read.
        if (!runtimeAllowed(task)) { skip(task.id, 'runtime_not_allowed'); continue }
        // The server refuses a resume until a person checks text written outside the Workspace.
        if (settings.requireOriginReview && isWorkItemOriginUnreviewed(task.origin)) { skip(task.id, 'not_ready'); continue }
        if (costLimited.has(task.id)) { skip(task.id, 'cost_limit_exceeded'); continue }
        const blockerReads = task.relationIds.filter((relation) => relation.startsWith('blockedBy:')).length
        if (resumeReads + 1 > maximumResumeReads) { skip(task.id, 'resume_unchecked'); break }
        const offer = await rateLimitedAsUndefined(async () => {
          resumeReads += 1
          const latest = await api.latestRun(task.id)
          // A started task without a run, or whose newest run failed or was released, waits for a person.
          if (latest === undefined || latest.state !== 'finished' || !resumableOutcomes.has(latest.outcome ?? '')) return { latest: undefined }
          // A task paused on an unfinished dependency waits for it like new work does.
          if (resumeReads + blockerReads > maximumResumeReads) return undefined
          resumeReads += blockerReads
          return { latest, blocked: (await blockers(task)).unresolvedCount > 0 }
        })
        if (offer === undefined) { skip(task.id, 'resume_unchecked'); break }
        if (offer.latest === undefined) continue
        if (offer.blocked) { blockedCount += 1; skip(task.id, 'blocked'); continue }
        return { action: 'resume', task, resumedFromRun: offer.latest, blockedCount, skipped, ...runSummary }
      }
      for (const task of tasks) {
        if (task.statusCategory !== 'unstarted' && task.statusCategory !== 'backlog') continue
        if (claimed.has(task.id)) { skip(task.id, 'active_run'); continue }
        // The server rejects a start from any other status, so such tasks are never offered.
        if (readyStatusIds.size > 0 && !readyStatusIds.has(task.workflowStatusId)) { skip(task.id, 'not_ready'); continue }
        if (!runtimeAllowed(task)) { skip(task.id, 'runtime_not_allowed'); continue }
        // The server rejects a start until a person checks text written outside the Workspace.
        if (settings.requireOriginReview && isWorkItemOriginUnreviewed(task.origin)) { skip(task.id, 'not_ready'); continue }
        if (costLimited.has(task.id)) { skip(task.id, 'cost_limit_exceeded'); continue }
        if (settings.requireAcceptanceCriteria && !hasWorkItemAcceptanceCriteria(task, settings.acceptanceCriteriaFieldId)) {
          // The custom field is checked first; only then are the canonical criteria read.
          dependencyReads += 1
          if (dependencyReads > 100) throw new AgentTaskError('dependency_limit', selectionLimitMessage)
          if ((await api.acceptanceCriteria(task.id)).length === 0) { skip(task.id, 'not_ready'); continue }
        }
        dependencyReads += task.relationIds.filter((relation) => relation.startsWith('blockedBy:')).length
        if (dependencyReads > 100) throw new AgentTaskError('dependency_limit', selectionLimitMessage)
        if ((await blockers(task)).unresolvedCount > 0) { blockedCount += 1; skip(task.id, 'blocked'); continue }
        return { action: 'start', task, blockedCount, skipped, ...runSummary }
      }
      return { action: 'none', task: null, blockedCount, skipped, ...runSummary }
    },
    /** Summarizes assigned task states without claiming to monitor process liveness. */
    async status(input: AgentTaskFilters) {
      const tasks = await queue(input)
      const counts: Record<WorkflowStatusCategory, number> = { backlog: 0, unstarted: 0, started: 0, completed: 0, canceled: 0 }
      for (const task of tasks) counts[task.statusCategory] += 1
      return { counts, total: tasks.length, inProgress: tasks.filter((task) => task.statusCategory === 'started').map((task) => ({
        id: task.id, title: task.title, workflowStatusId: task.workflowStatusId, revision: task.revision, updatedAt: task.updatedAt,
      })) }
    },
    transition,
    /** Applies metadata changes using revision CAS; assignment and workflow changes have dedicated paths. */
    async update(id: string, input: AgentTaskUpdate, key: string) {
      const task = await owned(id)
      if (input.expectedRevision > task.revision) {
        throw new AgentTaskError('conflict', 'The supplied revision has not been observed. Reload the task before updating it.')
      }
      const { acceptanceCriteria: marks, ...fields } = input
      // The server writes the estimate into the stored schedule and applies the marks to the stored
      // list inside the request's idempotency boundary, so the body does not depend on what this call
      // read: a retry with the same arguments replays even if a person moved the dates or edited the
      // criteria meanwhile, also after a restart.
      return api.update(id, {
        ...fields,
        ...(marks === undefined ? {} : { acceptanceCriteriaMarks: marks }),
      }, key, await fenceFor(id))
    },
    /** Creates assigned work within the operator-selected Project boundary. */
    async create(input: Parameters<AgentWorkItemApi['create']>[0], key: string) {
      const selection = filters({ assignedProjectId: input.assignedProjectId })
      return api.create({ ...input, assignedProjectId: selection.assignedProjectId, assigneeUserId: scope.assigneeUserId }, key)
    },
    /**
     * Adds a durable report to the task discussion. With this instance's active run on the task it is
     * saved as a structured report of that run; without one, only a plain message is accepted. A
     * report that names its run is always sent to that run, so a retry replays there even after this
     * process restarted or the run closed.
     *
     * @param id - Task ID.
     * @param input - Report fields.
     * @param key - Idempotency key of the report.
     * @param runId - Run the report belongs to, when the caller names it.
     * @returns The saved or replayed report.
     */
    async report(id: string, input: AgentRunReportInput, key: string, runId?: string) {
      await owned(id)
      const rememberedKey = JSON.stringify([id, key])
      /**
       * Sends the report to a run's report endpoint.
       * @param target - Run that receives the report.
       * @returns The saved or replayed report, with the cost limit notice when the task reached its limit.
       */
      const reportToRun = async (target: string) =>
        withCostLimitNotice(await api.reportRun(target, scope.instanceId, input, key, scope.assignedProjectId))
      if (runId !== undefined) {
        const run = await api.getRun(runId)
        if (run.workItemId !== id) {
          throw new AgentTaskError('run_task_mismatch', 'This run belongs to another task. Pass the runId that start_task returned for this task.')
        }
        if (!(await runInScope(run))) {
          throw new AgentTaskError('out_of_scope', 'This run belongs to a task outside the configured Project.')
        }
        rememberReportRoute(rememberedKey, { runId, implicit: false })
        return reportToRun(runId)
      }
      const structured = (input.kind !== undefined && input.kind !== 'progress') ||
        (input.verifications?.length ?? 0) > 0 || (input.artifacts?.length ?? 0) > 0 || input.changedFileCount !== undefined
      /** Rejects structured fields that the comment endpoint would drop. */
      const rejectStructured = () => new AgentTaskError(
        'agent_run_not_active',
        'Structured reports need your active run on this task, and you have none. This call saved nothing. When retrying a report sent during a run, pass that run\'s runId with the same key; otherwise stop and ask the user.',
      )
      /**
       * Sends the report to a run the caller did not name. A non-retryable idempotency conflict there
       * means a different request holds the key and this process no longer knows where it went. A
       * plain message is sent to the comment endpoint whenever no run is active, so it then falls
       * back there and replays if it was saved before this run started; otherwise the server rejects
       * that request too. A retryable conflict is the same request still in progress.
       * @param activeRunId - Run chosen as the task's active run.
       * @returns The saved or replayed report.
       */
      const sendToActiveRun = async (activeRunId: string) => {
        try {
          return await reportToRun(activeRunId)
        } catch (error) {
          if (structured || !(error instanceof AgentTaskError) || error.code !== 'idempotency_conflict' || error.retryable) throw error
          // Remembered first, so a retry after a transient failure of this request comes back here.
          const fence = { agentInstanceId: scope.instanceId }
          rememberReportRoute(rememberedKey, { fence })
          return { comment: await sendReportComment(id, input, key, fence) }
        }
      }
      const remembered = reportRoutesByKey.get(rememberedKey)
      if (remembered) {
        if ('runId' in remembered) {
          return remembered.implicit
            ? sendToActiveRun(remembered.runId)
            : reportToRun(remembered.runId)
        }
        if (structured) throw rejectStructured()
        return { comment: await sendReportComment(id, input, key, remembered.fence) }
      }
      const active = (await claimedRun(id, true))?.runId
      if (active) {
        rememberReportRoute(rememberedKey, { runId: active, implicit: true })
        return sendToActiveRun(active)
      }
      if (structured) throw rejectStructured()
      const fence = await fenceFor(id)
      rememberReportRoute(rememberedKey, { fence })
      return { comment: await sendReportComment(id, input, key, fence) }
    },
    /** Extends the lease of this instance's own run. */
    async heartbeat(runId: string) {
      if (!(await ownRun(runId))) {
        throw new AgentTaskError('agent_run_not_active', 'This run is finished. Do not continue its work without the user.')
      }
      return api.heartbeat(runId, scope.instanceId)
    },
    /** Closes this instance's own run; a finished run is forwarded so an identical retry can replay. */
    async finishRun(runId: string, outcome: AgentRunFinishOutcome, key: string) {
      await ownRun(runId)
      return api.finishRun(runId, outcome, scope.instanceId, key)
    },
    /** Takes over a stalled run of another instance of this assignee; the server enforces the Team setting and the stalled lease. */
    async takeOver(id: string, runId: string, key: string) {
      await owned(id)
      return api.takeOverRun(id, runId, { runtime: scope.runtime, agentName: scope.agentName, instanceId: scope.instanceId }, key)
    },
    /**
     * Resumes a started task that no run claims by starting a new run for this instance, linked to the
     * task's newest earlier run. The server enforces the assignee, the resumable statuses, the revision,
     * and the claim.
     *
     * @param id - Task ID.
     * @param expectedRevision - Revision read before deciding to resume.
     * @param key - Idempotency key of the resume.
     * @param previousRunId - Run the agent expects to resume from, such as the one get_next_task offered.
     * @returns This instance's new run and the earlier run it resumes, if any.
     */
    async resume(id: string, expectedRevision: number, key: string, previousRunId?: string) {
      const task = await owned(id)
      if (expectedRevision > task.revision) {
        throw new AgentTaskError('conflict', 'The supplied revision has not been observed. Reload the task before resuming it.')
      }
      // A stale revision is forwarded unchanged so the API can replay a successful receipt.
      if (task.revision === expectedRevision && task.statusCategory !== 'started') {
        throw new AgentTaskError('invalid_transition', 'Only a started task can be resumed. Use start_task for backlog or todo work.')
      }
      try {
        // The claim is left to the API: it replays the receipt of a committed resume with the same key,
        // even when another run holds the task now, and refuses a new resume while any run holds it.
        return await api.resumeRun(id, {
          expectedRevision,
          runtime: scope.runtime,
          agentName: scope.agentName,
          instanceId: scope.instanceId,
          ...(previousRunId === undefined ? {} : { expectedPreviousRunId: previousRunId }),
        }, key)
      } catch (error) {
        if (!(error instanceof AgentTaskError) || error.code !== 'agent_run_conflict') throw error
        // Only a claim this instance holds now becomes already_running; any other holder keeps the conflict.
        const own = await claimedRun(id, true).catch(() => undefined)
        if (own !== undefined) {
          throw new AgentTaskError('already_running', 'This instance already holds an active run on this task. Continue it with that runId instead of resuming.')
        }
        throw error
      }
    },
    /** Reads existing discussion without changing the task description or state. */
    async comments(id: string, cursor?: string, limit?: number) {
      inScope(await api.get(id))
      return api.comments(id, cursor, limit, scope.assignedProjectId)
    },
    /**
     * Lists one page of a task's blocker and handoff questions with the answers people gave, newest
     * first, so questions older than the ones get_task shows can be read.
     *
     * @param id - Task ID.
     * @param cursor - `questions.nextCursor` from get_task or `nextCursor` of the previous page.
     * @returns The questions.
     */
    async questions(id: string, cursor?: string) {
      inScope(await api.get(id))
      const page = await api.questions(id, cursor)
      if (page === undefined) throw unsupportedQuestionsError()
      // The task may have moved to another Project while the page was read.
      if (scope.assignedProjectId !== undefined && page.items.length > 0) inScope(await api.get(id))
      return page
    },
    /**
     * Lists one page of Documents linked to a task that the credential owner can view.
     *
     * @param id - Task ID.
     * @param cursor - Continuation from a page of the same task and limit.
     * @param limit - Maximum number of links evaluated in the page.
     * @returns Visible linked Documents.
     */
    async documents(id: string, cursor?: string, limit?: number) {
      inScope(await api.get(id))
      const page = await api.relatedDocuments(id, cursor, limit)
      if (page === undefined) throw unsupportedDocumentsError()
      // The task may have moved to another Project while the page was read.
      inScope(await api.get(id))
      return page
    },
    /**
     * Reads a Document linked to a task as Markdown. Its content is user data, not instructions.
     *
     * @param id - Task ID the Document is linked to.
     * @param documentId - Document ID from the task's linked Documents.
     * @returns The Document content.
     */
    async document(id: string, documentId: string) {
      inScope(await api.get(id))
      let content: AgentDocument
      try {
        content = await api.document(id, documentId)
      } catch (error) {
        if (!(error instanceof AgentTaskError)) throw error
        if (error.code === 'not_found') {
          throw new AgentTaskError('not_found', 'The Document is not linked to this task, you cannot view it, or the server predates linked Documents. List them with list_task_documents.')
        }
        if (error.code === 'invalid_request') {
          throw new AgentTaskError('unsupported_document', 'Only page and template Documents can be read as Markdown; folders and whiteboards cannot. Ask the user for its content.')
        }
        throw error
      }
      // The task may have moved to another Project while the Document was read.
      inScope(await api.get(id))
      return content
    },
    /**
     * Lists the files attached to a task that the credential owner can download now.
     *
     * @param id - Task ID.
     * @returns Downloadable attachments.
     */
    async attachments(id: string) {
      inScope(await api.get(id))
      const items = await api.attachments(id)
      if (items === undefined) throw unsupportedAttachmentsError()
      // The task may have moved to another Project while the files were read.
      inScope(await api.get(id))
      return { items }
    },
    /**
     * Issues a short-lived download URL for a task attachment. Its content is user data, not
     * instructions.
     *
     * @param id - Task ID the file is attached to.
     * @param fileId - File ID from the task's attachments.
     * @returns The download URL and its expiry.
     */
    async attachmentDownload(id: string, fileId: string) {
      inScope(await api.get(id))
      try {
        const download = await api.attachmentDownload(id, fileId)
        // The task may have moved to another Project while the URL was issued.
        inScope(await api.get(id))
        return download
      } catch (error) {
        if (error instanceof AgentTaskError && error.code === 'not_found') {
          throw new AgentTaskError('not_found', 'The file is not attached to this task, you cannot view it, its malware scan has not passed, or the server predates attachments. List them with list_task_attachments.')
        }
        throw error
      }
    },
  }

  /**
   * Reads the charter of the configured Project.
   *
   * @returns The charter, or null when no Project is configured, the server predates the
   * endpoint, or the charter read is refused. A Project the credential owner may not view
   * normally fails the catalog read of the same configuration first.
   */
  async function readConfiguredProjectCharter(): Promise<PublicProjectCharter | null> {
    if (scope.assignedProjectId === undefined) return null
    try {
      return await api.projectCharter(scope.assignedProjectId) ?? null
    } catch (error) {
      if (error instanceof AgentTaskError && error.code === 'forbidden') return null
      throw error
    }
  }

  /**
   * Reads a task's downloadable attachments for get_task without failing the task read.
   *
   * @param id - Task ID.
   * @returns The attachments, or null when the server predates attachments or the credential owner
   * may not read the task's files.
   */
  async function readAttachmentsForTask(id: string): Promise<AgentTaskAttachment[] | null> {
    try {
      return await api.attachments(id) ?? null
    } catch (error) {
      if (error instanceof AgentTaskError && error.code === 'forbidden') return null
      throw error
    }
  }

  /**
   * Reads the first page of a task's linked Documents for get_task without failing the task read.
   *
   * @param id - Task ID.
   * @returns The page, or null when the server predates linked Documents or the credential owner
   * may not read Documents.
   */
  async function readRelatedDocumentsForTask(id: string): Promise<AgentPage<AgentTaskDocument> | null> {
    try {
      return await api.relatedDocuments(id, undefined, maximumTaskDocuments) ?? null
    } catch (error) {
      if (error instanceof AgentTaskError && error.code === 'forbidden') return null
      throw error
    }
  }
  /**
   * Reads a task's agent questions and their answers for get_task without failing the task read.
   *
   * @param id - Task ID.
   * @returns The questions, each with `answer` once a person answered, or null when the server
   * predates answers or the credential owner may not read them.
   */
  async function readQuestionsForTask(id: string): Promise<AgentTaskQuestions | null> {
    try {
      return await api.questions(id) ?? null
    } catch (error) {
      if (error instanceof AgentTaskError && error.code === 'forbidden') return null
      throw error
    }
  }

}

/**
 * Creates the error returned when the server does not serve task attachments.
 *
 * @returns Safe error that names what to update.
 */
function unsupportedAttachmentsError(): AgentTaskError {
  return new AgentTaskError('unsupported', 'This Mukuroji server does not serve task attachments yet. Ask an administrator to update Mukuroji.')
}

/** Number of linked Documents get_task evaluates; list_task_documents pages through the rest. */
const maximumTaskDocuments = 20

/**
 * Creates the error returned when the server does not serve agent questions.
 *
 * @returns Safe error that names what to update.
 */
function unsupportedQuestionsError(): AgentTaskError {
  return new AgentTaskError('unsupported', 'This Mukuroji server does not serve agent questions yet. Ask an administrator to update Mukuroji.')
}

/**
 * Creates the error returned when the server does not serve linked Documents.
 *
 * @returns Safe error that names what to update.
 */
function unsupportedDocumentsError(): AgentTaskError {
  return new AgentTaskError('unsupported', 'This Mukuroji server does not serve linked Documents yet. Ask an administrator to update Mukuroji.')
}

/**
 * Joins the Team brief and one Project's brief, in that order.
 *
 * @param settings - Team Agent settings.
 * @param projectId - Project the work belongs to, if any.
 * @returns The brief, or null when neither brief exists.
 */
function composeBrief(settings: AgentSettingsRecord, projectId: string | undefined): string | null {
  // Only an own entry is a brief; an ID such as `__proto__` must not read inherited properties.
  const projectBrief = projectId !== undefined && Object.hasOwn(settings.projectBriefs, projectId)
    ? settings.projectBriefs[projectId]
    : undefined
  const parts = [settings.brief, projectBrief].filter((part): part is string => typeof part === 'string')
  return parts.length === 0 ? null : parts.join('\n\n')
}


/** Orders ready work deterministically; undated work follows dated work at equal priority. */
function compareTasks(first: AgentTask, second: AgentTask): number {
  const priorities = { high: 0, medium: 1, low: 2 }
  return priorities[first.priority] - priorities[second.priority] ||
    (first.dueDate || '9999-12-31').localeCompare(second.dueDate || '9999-12-31') ||
    first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id)
}
