import {
  isProjectAgentRuntimeAllowed,
  type AgentRunRuntime,
  type AgentSettings,
  type ProjectAgentPolicy,
  type ResolvedWorkItemConfiguration,
} from '@mukuroji/contracts'
import {
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
  type MutationAuditContext,
} from '../../modules/audit/audit'
import {
  CollaborationError,
  type CollaborationAuthorizationConditionCheck,
} from '../../modules/collaboration/collaboration'
import {
  AgentRunError,
  createAgentRunCommitConflictError,
  createAgentRunConflictError,
  createAgentRunForbiddenError,
  createAgentRunIntegrityError,
  createAgentRunNotActiveError,
  createAgentRunNotificationMetadata,
  createAgentRunRuntimeNotAllowedError,
  describeHoldingRun,
  finishAgentRun,
  type AgentRunAssigneeNotification,
  type AgentRunTransactItem,
  type StoredAgentRun,
  type ValidatedAgentRunFence,
} from '../../modules/agent-runs'
import { ProjectDataError } from '../../modules/directory'
import {
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  type ExpectedWorkItemGeneration,
  type NamedWorkItemDeletionFence,
  type TeamIssueResponseItem,
} from '../../modules/work-items'
import { workItemDependencies } from './app-dependencies'
import { canAccessAssignedProject, type WorkspacePrincipal } from './project-access'
import type { TeamPermissionContext } from './workspace-access'

/** Context passed to an extension after the Work Item update was authorized and validated. */
export type PublicWorkItemUpdateExtensionContext = {
  /** Authorized principal of the credential owner. */
  principal: WorkspacePrincipal
  /** Strongly read Work Item before the update. */
  issue: TeamIssueResponseItem
  /** Team configuration used to validate the update. */
  resolvedConfiguration: ResolvedWorkItemConfiguration
  /** Audit context shared by every event of the logical mutation. */
  auditContext: MutationAuditContext
  /** Mutation time. */
  now: Date
}

/** Writes and hooks an extension contributes to one Work Item update transaction. */
export type PreparedPublicWorkItemUpdateExtension = {
  /** Writes committed atomically with the Work Item update. */
  transactItems: AgentRunTransactItem[]
  /**
   * Creation generation of the Work Item the extension read, added to the canonical row's condition so
   * that a Work Item deleted and created again under the same ID cannot take this update. A recreated
   * Work Item starts at revision 1 and may carry the same creation time, so neither the revision the
   * update fences nor that time alone could tell it apart (ADR 0149).
   */
  expectedGeneration?: ExpectedWorkItemGeneration
  /**
   * Builds the replay receipt from the public Work Item receipt.
   * @param workItem - Allowlisted public Work Item receipt.
   * @returns Exact status and body to replay.
   */
  createReceipt?(workItem: Record<string, unknown>): {
    /** Replayed HTTP status. */
    status: 200 | 201
    /** Replayed body. */
    body: unknown
  }
  /** Runs after the update committed; must not fail the committed update. */
  afterCommit?(): Promise<void>
  /**
   * Translates a failed update into the precise error to report.
   * @param error - Error raised by the update.
   * @returns The error to throw.
   */
  classifyFailure(error: unknown): Promise<unknown>
}

/** Agent Run behavior attached to a public Work Item update. */
export type PublicWorkItemUpdateExtension = {
  /**
   * Validates Agent Run state and returns the writes to commit with the update.
   * @param context - Authorized update context.
   * @returns Prepared writes and hooks.
   */
  prepare(context: PublicWorkItemUpdateExtensionContext): Promise<PreparedPublicWorkItemUpdateExtension>
}

/** Fence state read before a mutation, reused to build writes and classify failures. */
export type AgentRunFenceResolution = {
  /** Active run the caller holds, when it sent one. */
  run?: StoredAgentRun
}

/**
 * Checks whether an error is the Work Item adapter's Agent Run fence conflict.
 *
 * @param error - Thrown value.
 * @returns True for an Agent Run fence conflict.
 */
export function isAgentRunFenceConflict(error: unknown): boolean {
  return error instanceof ProjectDataError && error.code === 'AgentRunFenceConflict'
}

/**
 * Verifies the caller's fence against current run and claim rows before a mutation.
 *
 * @param principal - Authorized principal of the credential owner.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Mutated Work Item.
 * @param fence - Validated fence from the request.
 * @param now - Mutation time.
 * @returns The caller's run when it holds one.
 */
export async function resolveAgentRunFence(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  fence: ValidatedAgentRunFence,
  now: Date,
): Promise<AgentRunFenceResolution> {
  const store = workItemDependencies.agentRuns
  const claim = await store.getClaim(principal.directoryId, teamId, workItemId)
  if (fence.agentRunId === undefined) {
    // An instance ID identifies an agent only together with the member it acts for.
    if (claim && (claim.instanceIdHash !== fence.instanceIdHash || claim.assigneeUserId !== principal.userKey)) {
      const holder = await store.getRun(principal.directoryId, teamId, claim.runId)
      if (!holder || holder.state !== 'active') throw createAgentRunIntegrityError()
      throw createAgentRunConflictError(describeHoldingRun(holder, now))
    }
    if (claim) {
      // The caller holds the claim without naming its run, so the claimed run is fenced like a named one.
      const held = await store.getRun(principal.directoryId, teamId, claim.runId)
      if (
        !held || held.state !== 'active' || held.workItemId !== workItemId ||
        held.instanceIdHash !== claim.instanceIdHash || held.assigneeUserId !== claim.assigneeUserId
      ) {
        throw createAgentRunIntegrityError()
      }
      return { run: held }
    }
    // An agent whose run a person released must stop even when it no longer sends the run ID. The
    // revocation is read consistently, and the transaction checks it again.
    if (await store.isInstanceRevoked(principal.directoryId, teamId, {
      workItemId,
      assigneeUserId: principal.userKey,
      instanceIdHash: fence.instanceIdHash ?? '',
    })) {
      throw createAgentRunNotActiveError()
    }
    return {}
  }
  const run = await store.getRun(principal.directoryId, teamId, fence.agentRunId)
  if (!run || run.workItemId !== workItemId || run.state !== 'active') throw createAgentRunNotActiveError()
  if (run.assigneeUserId !== principal.userKey) throw createAgentRunForbiddenError()
  if (run.instanceIdHash !== fence.instanceIdHash) throw createAgentRunNotActiveError()
  if (!claim) throw createAgentRunIntegrityError()
  if (claim.runId !== run.runId) {
    const holder = await store.getRun(principal.directoryId, teamId, claim.runId)
    if (!holder || holder.state !== 'active') throw createAgentRunIntegrityError()
    throw createAgentRunNotActiveError()
  }
  return { run }
}

/**
 * Re-reads run and claim rows after a fenced write failed and reports the precise reason.
 *
 * @param principal - Authorized principal.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Mutated Work Item.
 * @param fence - Validated fence from the request.
 * @param error - Error raised by the write.
 * @param now - Classification time.
 * @returns The error to throw.
 */
export async function classifyAgentRunFenceFailure(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  fence: ValidatedAgentRunFence,
  error: unknown,
  now: Date,
): Promise<unknown> {
  if (!isAgentRunFenceConflict(error)) return error
  try {
    await resolveAgentRunFence(principal, teamId, workItemId, fence, now)
  } catch (classified) {
    return classified
  }
  return new AgentRunError('conflict', 'The Agent Run claim changed during the request. Reload the task and retry.')
}

/**
 * Project agent runtime policy (ADR 0137) one run start, resume, or take over was authorized
 * against, with the fence that commits it.
 */
export type ProjectAgentRuntimePolicyFence = {
  /** Policy as read, or undefined for a Work Item that is not assigned to a Project. */
  policy?: ProjectAgentPolicy
  /**
   * ConditionChecks committed with the run, so a policy saved after the read fails the run instead
   * of being missed. Empty for a Work Item outside any Project, whose reassignment the run's Work
   * Item revision check already fences.
   */
  conditionChecks: AgentRunTransactItem[]
}

/**
 * Checks a run's runtime against the policy of the Work Item's Project and builds the fence that
 * commits it. Every transport reaches start, resume, and take over through the Public API Agent Run
 * service, so this is the one place the policy is applied.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team that owns the Work Item.
 * @param projectId - Project the Work Item is assigned to, as read for the run; undefined for none.
 * @param runtime - Runtime the caller asked to run with.
 * @returns The policy that was read and its condition checks.
 * @throws AgentRunError forbidden with reason `runtime_not_allowed` when the Project does not allow
 * the runtime.
 */
export async function prepareProjectAgentRuntimePolicyFence(
  directoryId: string,
  teamId: string,
  projectId: string | undefined,
  runtime: AgentRunRuntime,
): Promise<ProjectAgentRuntimePolicyFence> {
  if (projectId === undefined) return { conditionChecks: [] }
  const store = workItemDependencies.agentRuns
  const policy = await store.getProjectAgentPolicy(directoryId, teamId, projectId)
  if (!isProjectAgentRuntimeAllowed(policy, runtime)) {
    throw createAgentRunRuntimeNotAllowedError(runtime, policy.allowedRuntimes)
  }
  return {
    policy,
    conditionChecks: [store.createProjectAgentPolicyRevisionCheck(directoryId, teamId, projectId, policy.revision)],
  }
}

/**
 * Explains a cancelled run transaction by re-reading the Project's runtime policy, so a manager who
 * narrowed it during the request gets the policy refusal instead of a retryable failure.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team that owns the Work Item.
 * @param fence - Policy the run was authorized against.
 * @param runtime - Runtime the caller asked to run with.
 * @returns The error to throw, or undefined when the policy does not explain the failure.
 */
export async function explainProjectAgentRuntimePolicyChange(
  directoryId: string,
  teamId: string,
  fence: ProjectAgentRuntimePolicyFence,
  runtime: AgentRunRuntime,
): Promise<AgentRunError | undefined> {
  const used = fence.policy
  if (!used) return undefined
  const latest = await workItemDependencies.agentRuns.getProjectAgentPolicy(directoryId, teamId, used.projectId)
  if (!isProjectAgentRuntimeAllowed(latest, runtime)) {
    return createAgentRunRuntimeNotAllowedError(runtime, latest.allowedRuntimes)
  }
  if (latest.revision !== used.revision) {
    return new AgentRunError('conflict', "The Project's agent policy changed during the request. Retry the request.")
  }
  return undefined
}

/** Attempts a close makes before a report or heartbeat that keeps moving the run is reported as a conflict. */
const AGENT_RUN_CLOSE_ATTEMPTS = 3

/**
 * Commits a close built with `fenceProgress` from an active run as read.
 *
 * A report, heartbeat, or lease extension of the same run that commits after the read fails the
 * close's progress fence. The close is then not committed, and the caller rebuilds it from a fresh
 * read so that its response and receipt describe the row it commits.
 *
 * @param items - Close writes first, then the caller's other writes.
 * @param fenceItemCount - Number of leading close writes.
 * @param run - Active run the close was built from.
 * @returns True once committed; false when the run moved and the close must be rebuilt.
 */
export async function commitProgressFencedClose(
  items: readonly AgentRunTransactItem[],
  fenceItemCount: number,
  run: StoredAgentRun,
): Promise<boolean> {
  const store = workItemDependencies.agentRuns
  try {
    await store.commit(items, fenceItemCount)
    return true
  } catch (error) {
    if (!(error instanceof AgentRunError) || error.reason !== 'agent_run_not_active') throw error
    const latest = await store.getRun(run.directoryId, run.teamId, run.runId)
    const moved = latest?.state === 'active' && latest.instanceIdHash === run.instanceIdHash &&
      (latest.reportCount !== run.reportCount || latest.lastHeartbeatAt !== run.lastHeartbeatAt)
    if (!moved) throw error
    return false
  }
}

/**
 * Repeats a progress-fenced close until it commits from an unchanged read.
 *
 * @param closeOnce - Reads the run, commits its close, and returns the response, or undefined when
 *   {@link commitProgressFencedClose} reported that the run moved after the read.
 * @returns The response of the committed close.
 */
export async function retryProgressFencedClose<T>(closeOnce: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < AGENT_RUN_CLOSE_ATTEMPTS; attempt += 1) {
    const response = await closeOnce()
    if (response !== undefined) return response
  }
  throw createAgentRunCommitConflictError()
}

/**
 * Extends a run lease after a fenced mutation committed, never failing that mutation.
 *
 * @param run - Run that fenced the mutation, if the caller held one.
 * @param now - Time the mutation committed.
 */
async function extendLeaseBestEffort(run: StoredAgentRun | undefined, now: Date): Promise<void> {
  if (!run) return
  try {
    await workItemDependencies.agentRuns.extendLeaseAfterMutation(run, now)
  } catch (error) {
    console.error('Failed to extend an Agent Run lease after a fenced mutation.', {
      errorType: error instanceof Error ? error.name : 'unknown',
    })
  }
}

/**
 * Creates the extension that fences a public Work Item update with the caller's run.
 *
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Mutated Work Item.
 * @param fence - Validated fence from the request.
 * @returns Update extension.
 */
export function createAgentRunMutationFenceExtension(
  teamId: string,
  workItemId: string,
  fence: ValidatedAgentRunFence,
): PublicWorkItemUpdateExtension {
  return {
    async prepare({ principal, issue, now }) {
      const store = workItemDependencies.agentRuns
      const { run } = await resolveAgentRunFence(principal, teamId, workItemId, fence, now)
      // A run outlives a reassignment only until its lease expires; the former assignee's agent
      // must not renew it. The update's revision check covers a reassignment after this read.
      if (run && issue.assigneeUserId !== run.assigneeUserId) throw createAgentRunForbiddenError()
      return {
        // Lease state is only checked here; extending it after the commit with a newer-time
        // condition keeps a slow update from overwriting a later heartbeat.
        transactItems: store.createMutationFenceConditionChecks({
          directoryId: principal.directoryId,
          teamId,
          workItemId,
          instanceIdHash: fence.instanceIdHash ?? '',
          assigneeUserId: principal.userKey,
          ...(run ? { run } : {}),
          now,
        }),
        classifyFailure: (error) =>
          classifyAgentRunFenceFailure(principal, teamId, workItemId, fence, error, now),
        afterCommit: () => extendLeaseBestEffort(run, new Date()),
      }
    },
  }
}

/**
 * Audit sequence slot of an Agent Run event committed with a Work Item update or deletion, or with
 * the comment of a report. Audit event IDs derive from the idempotency key and the slot, and the
 * Work Item or comment event uses slot 0.
 */
export const AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM = 1

/**
 * Project scope of the Work Item an Agent Run event belongs to, as read in the same transaction.
 *
 * Pass it only when the transaction also fences the Work Item's Project, through a revision check,
 * a Work Item write, a comment write, or a condition check on the Work Item's Project. Webhook
 * delivery authorizes the event against this Project, so an event without it is never delivered.
 */
export type AgentRunAuditProjectScope = {
  /** Project the Work Item is assigned to, or undefined for a Team-only Work Item. */
  projectId: string | undefined
}

/**
 * Builds an immutable audit event for an Agent Run lifecycle change.
 *
 * @param auditContext - Audit context of the logical mutation.
 * @param run - Run after the change.
 * @param action - Lifecycle action.
 * @param summary - Human-readable summary.
 * @param projectScope - Work Item Project fenced by the same transaction, or undefined when none is.
 * @param sequence - Audit sequence slot; pass {@link AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM} when another event shares the transaction.
 * @param notification - Assignee notification the event carries, when the Team turned it on.
 * @returns Audit put, or undefined when auditing is not configured.
 */
export function createAgentRunAuditPut(
  auditContext: MutationAuditContext,
  run: StoredAgentRun,
  action: 'started' | 'resumed' | 'reported' | 'finished' | 'released' | 'taken-over' | 'answered',
  summary: string,
  projectScope: AgentRunAuditProjectScope | undefined,
  sequence?: number,
  notification?: AgentRunAssigneeNotification,
): AgentRunTransactItem | undefined {
  return createMutationAuditEventPut(getConfiguredAuditTableName(), auditContext, {
    directoryId: run.directoryId,
    eventType: `agent-run.${action}`,
    entityType: 'agent-run',
    entityId: `team/${run.teamId}/agent-run/${run.runId}`,
    action,
    ...(sequence === undefined ? {} : { sequence }),
    summary,
    changes: [],
    metadata: {
      adapter: 'agent-run',
      teamId: run.teamId,
      issueId: run.workItemId,
      workItemEntityId: createTeamIssueAuditEntityId(run.teamId, run.workItemId),
      deepLink: createTeamIssueDeepLink(run.teamId, run.workItemId),
      runId: run.runId,
      runtime: run.runtime,
      agentName: run.agentName,
      state: run.state,
      ...(run.outcome ? { outcome: run.outcome } : {}),
      ...(run.resumedFromRunId ? { resumedFromRunId: run.resumedFromRunId } : {}),
      ...(projectScope === undefined
        ? {}
        : {
            ...(projectScope.projectId === undefined ? {} : { projectId: projectScope.projectId }),
            projectScopeRecorded: true,
          }),
      ...(notification ? createAgentRunNotificationMetadata(run, notification) : {}),
    },
  })
}

/** Condition checks and hooks that fence a comment written by an agent. */
export type PreparedAgentRunCommentFence = {
  /** Condition checks committed with the comment. */
  conditionChecks: CollaborationAuthorizationConditionCheck[]
  /** Extends the run lease after the comment committed; never fails the comment. */
  afterCommit(): Promise<void>
  /**
   * Translates a failed comment write into the precise error to report.
   * @param error - Error raised by the comment write.
   * @returns The error to throw.
   */
  classifyFailure(error: unknown): Promise<unknown>
}

/**
 * Prepares the fence for a comment written by an agent.
 *
 * The comment writer accepts only ConditionCheck items, so the lease is extended after the commit.
 *
 * @param principal - Authorized principal of the credential owner.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Commented Work Item.
 * @param fence - Validated fence from the request.
 * @param workItemAssigneeUserId - Current assignee of the Work Item, as read before the comment.
 * @param now - Mutation time.
 * @returns Condition checks and hooks.
 */
export async function prepareAgentRunCommentFence(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  fence: ValidatedAgentRunFence,
  workItemAssigneeUserId: string,
  now: Date,
): Promise<PreparedAgentRunCommentFence> {
  const store = workItemDependencies.agentRuns
  const { run } = await resolveAgentRunFence(principal, teamId, workItemId, fence, now)
  // A run outlives a reassignment only until its lease expires; the former assignee's agent
  // must not renew it. The comment writer already conditions on the assignee it was given, so a
  // reassignment after this read still fails the comment.
  if (run && workItemAssigneeUserId !== run.assigneeUserId) throw createAgentRunForbiddenError()
  const conditionChecks = store.createMutationFenceConditionChecks({
    directoryId: principal.directoryId,
    teamId,
    workItemId,
    instanceIdHash: fence.instanceIdHash ?? '',
    assigneeUserId: principal.userKey,
    ...(run ? { run } : {}),
    now,
  }).flatMap((item) => item.ConditionCheck ? [{ ConditionCheck: item.ConditionCheck }] : [])
  return {
    conditionChecks,
    afterCommit: () => extendLeaseBestEffort(run, new Date()),
    async classifyFailure(error) {
      if (!(error instanceof CollaborationError) || error.code !== 'CollaborationAuthorizationChanged') return error
      try {
        await resolveAgentRunFence(principal, teamId, workItemId, fence, new Date())
      } catch (classified) {
        return classified
      }
      return error
    },
  }
}

/**
 * Builds the writes that release a Work Item's active run when the Work Item leaves active use, or
 * prove that no run holds it, for the same transaction as that Work Item write.
 *
 * @param principal - Authorized principal removing the Work Item.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item being deleted or archived.
 * @param auditContext - Audit context of the Work Item write.
 * @param now - Write time.
 * @param summary - Audit summary of the release.
 * @returns Writes committed with the Work Item write.
 */
export async function createAgentRunReleaseOnRemovalItems(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  auditContext: MutationAuditContext,
  now: Date,
  summary: string,
): Promise<AgentRunTransactItem[]> {
  const store = workItemDependencies.agentRuns
  const claim = await store.getClaim(principal.directoryId, teamId, workItemId)
  if (!claim) return [store.createClaimAbsentCheck(principal.directoryId, teamId, workItemId)]
  const run = await store.getRun(principal.directoryId, teamId, claim.runId)
  if (!run || run.state !== 'active' || run.workItemId !== workItemId) throw createAgentRunIntegrityError()
  const released = finishAgentRun(run, 'released', principal.userKey, now)
  const auditPut = createAgentRunAuditPut(
    // A release caused by a Work Item removal is announced by the Work Item event, so it is not
    // delivered to webhooks.
    auditContext, released, 'released', summary, undefined, AGENT_RUN_AUDIT_SEQUENCE_WITH_WORK_ITEM,
  )
  return [...store.createCloseItems(released), ...(auditPut ? [auditPut] : [])]
}

/**
 * Builds the deletion fences that release a Work Item's active run, or prove that none exists.
 *
 * @param principal - Authorized principal deleting the Work Item.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Deleted Work Item.
 * @param auditContext - Audit context of the deletion.
 * @param now - Deletion time.
 * @returns Named fences committed with the deletion.
 */
export async function createAgentRunDeletionFences(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  auditContext: MutationAuditContext,
  now: Date,
): Promise<NamedWorkItemDeletionFence[]> {
  const items = await createAgentRunReleaseOnRemovalItems(
    principal,
    teamId,
    workItemId,
    auditContext,
    now,
    'Agent Run was released because its Work Item was deleted.',
  )
  return items.map((transactWriteItem): NamedWorkItemDeletionFence => ({ kind: 'agent-runs', transactWriteItem }))
}

/**
 * Removes the briefs of Projects the caller cannot view, so Team-level settings never reveal
 * Project-scoped text.
 *
 * @param principal - Caller.
 * @param permission - Caller's Team permission context.
 * @param settings - Team Agent settings.
 * @returns Settings with only visible Project briefs.
 */
export function withVisibleProjectBriefs(
  principal: WorkspacePrincipal,
  permission: TeamPermissionContext,
  settings: AgentSettings & { workspaceDefaultsRevision?: number },
): AgentSettings {
  // The Workspace defaults revision only fences runs on the server and is not part of the response.
  const { workspaceDefaultsRevision: _workspaceDefaultsRevision, ...response } = settings
  const projectBriefs = Object.fromEntries(Object.entries(response.projectBriefs)
    .filter(([projectId]) => canAccessAssignedProject(principal, permission, projectId, 'viewer')))
  return { ...response, projectBriefs }
}

/**
 * Maps values with at most a fixed number of concurrent calls, keeping the input order.
 *
 * Each worker takes the next value as soon as its call finishes, so one slow call delays only its
 * own worker instead of a whole batch. When a call rejects, calls already in flight finish but no
 * new call starts, and the returned promise rejects with the first error.
 *
 * @param values - Values to map.
 * @param concurrency - Largest number of calls in flight.
 * @param map - Asynchronous mapping.
 * @returns Mapped values in input order.
 */
export async function mapInOrderWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  // Boxed so a mapped value that is itself undefined stays distinguishable from a missing one.
  const results = new Map<number, { value: R }>()
  const entries = values.entries()
  // After one call rejects, the result is already lost, so no worker starts another call.
  let failed = false
  /** Maps values taken from the shared iterator until none remain or a call rejects. */
  const work = async () => {
    for (const [index, value] of entries) {
      if (failed) return
      try {
        results.set(index, { value: await map(value) })
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(concurrency, 1), values.length) }, work))
  return values.map((_, index) => {
    // Every index is set once its call resolves; a rejected call has already rejected above.
    const result = results.get(index)
    if (!result) throw new Error('A mapped value is missing.')
    return result.value
  })
}
