import { createHash } from 'node:crypto'
import type {
  AgentSettings,
  UpdateWorkItemAgentCostLimitRequest,
  UpdateWorkItemAgentCostLimitResponse,
  WorkItemAgentCostLimitReplacedSaveResponse,
  WorkItemAgentCostLimitResponse,
} from '@mukuroji/contracts'
import {
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
  type MutationAuditContext,
} from '../../modules/audit/audit'
import {
  AgentRunError,
  isSameWorkItemCostLimitSave,
  isSameWorkItemGeneration,
  isWorkItemCostLimitReached,
  readUpdateWorkItemAgentCostLimitRequest,
  resolveWorkItemCostLimit,
  type AgentRunTransactItem,
  type WorkItemAgentCostLimit,
  type WorkItemGeneration,
} from '../../modules/agent-runs'
import { ProjectDataError } from '../../modules/directory'
import { createWorkItemProjectConditionCheck, isTeamIssueNotFoundError } from '../../modules/work-items/adapter-out/dynamodb/work-item-client'
import { readAgentRunCostAccess } from '../shared/agent-run-cost-access'
import {
  markWorkItemAgentCostLimitWhenReached,
  readWorkItemAgentCost,
  readWorkItemGeneration,
  type WorkItemAgentCostLimitCheck,
} from '../shared/agent-run-cost-limit'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { createPlanningCallerAuthorizationConditionChecks } from '../shared/planning-access'
import {
  canWorkspaceBusinessWrite,
  hasEnterprisePermissionAtResource,
  requireWorkspaceBusinessWrite,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { getTeamIssuesTableName, loadAuthorizedTeamIssue } from '../shared/work-item-access'

/** Stable code of the refusal a viewer who may not change the limit receives. */
export const WORK_ITEM_AGENT_COST_LIMIT_FORBIDDEN_CODE = 'WorkItemAgentCostLimitForbidden'

/**
 * Builds the refusal a caller who may see the Work Item but not manage its Project receives.
 *
 * @returns Forbidden error with a stable code.
 */
function createWorkItemAgentCostLimitForbiddenError(): ProjectDataError {
  return new ProjectDataError(
    403,
    WORK_ITEM_AGENT_COST_LIMIT_FORBIDDEN_CODE,
    'Only a Workspace administrator, a Team manager, or a manager of the Work Item\'s Project can change its AI cost limit.',
  )
}

/**
 * Loads a Work Item for a caller who can see it. A Work Item the caller may not see answers like a
 * missing one, so the route does not reveal which Work Items exist.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The Project the Work Item is assigned to, its assignee, if any, and its creation generation,
 * which the mark and the cost belong to (ADR 0149).
 * @throws AgentRunError `not_found` when the caller may not see the Work Item.
 */
async function loadViewableWorkItemProject(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
): Promise<{
  /** Project the Work Item is assigned to, or undefined when it has none. */
  projectId: string | undefined
  /** Member key of the Work Item's assignee, or undefined when it has none. */
  assigneeUserId: string | undefined
  /**
   * Creation generation of the Work Item, the pair of its creation time and its key: a Work Item created
   * under the ID of a deleted one has none of its runs and is not held by its mark (ADR 0149).
   */
  generation: WorkItemGeneration
}> {
  try {
    const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
    return {
      projectId: detail.issue.assignedProjectId,
      assigneeUserId: detail.issue.assigneeUserId,
      generation: readWorkItemGeneration(detail.issue),
    }
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 403) {
      throw new AgentRunError('not_found', 'Work Item was not found.', { pointer: '/workItemId' })
    }
    throw error
  }
}

/**
 * Tells whether the limit endpoint's PUT route would let the caller in: it requires `work-items.write`
 * on the Work Item's Project, or on its Team for a Work Item without a Project, besides business write
 * access. An Enterprise role is evaluated at that resource, so `projects.manage` alone does not count;
 * a caller whom no Enterprise role governs writes by their Workspace role.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param projectId - Project the Work Item is in, or undefined when it has none.
 * @returns Whether the PUT route would authorize the caller.
 */
function canWriteWorkItemAgentCostLimit(principal: WorkspacePrincipal, teamId: string, projectId: string | undefined): boolean {
  if (!canWorkspaceBusinessWrite(principal)) return false
  if (principal.enterpriseAuthorizationEvaluation === undefined) return true
  return hasEnterprisePermissionAtResource(principal, 'work-items.write', projectId === undefined
    ? { workspaceId: principal.directoryId, kind: 'team', targetId: teamId }
    : { workspaceId: principal.directoryId, kind: 'project', targetId: projectId, parentTeamId: teamId })
}

/**
 * Builds the answer to a save whose Work Item was deleted after the save committed, whether or not
 * another Work Item holds the ID now (ADR 0149). It carries only what the save committed for the deleted
 * Work Item: the row belongs to whichever Work Item holds the ID, and nobody can read the deleted one any
 * more, so neither the row nor the deleted Work Item's mark is reported.
 *
 * @param workItemId - Work Item ID the save named.
 * @param update - The committed change.
 * @returns The response body.
 */
function toReplacedWorkItemSaveResponse(
  workItemId: string,
  update: UpdateWorkItemAgentCostLimitRequest,
): WorkItemAgentCostLimitReplacedSaveResponse {
  return {
    workItemReplaced: true,
    workItemId,
    workItemGeneration: update.expectedWorkItemGeneration,
    revision: update.expectedRevision + 1,
    limitMicroUsd: update.limitMicroUsd,
  }
}

/**
 * Reads where the Work Item a committed save was made for is now, from a strongly consistent read. Read
 * after the cost limit row, a matching creation shows that the row was not yet a successor's: the row
 * itself names no creation for the manager's limit (ADR 0149). The caller was already authorized for the
 * save, and nothing of the Work Item read here is returned.
 *
 * Any failure other than a missing Work Item answers the retryable `503`, whatever its own status: the save
 * has committed, and a `4xx` would tell the manager that it was refused. The retry replays it from its
 * receipt. The failure itself is logged, since the error answered no longer names it.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param generation - Creation the save was made for.
 * @param correlationId - Correlation ID of the request, logged with a failed read.
 * @returns The Project the Work Item is in now, or undefined when another Work Item holds the ID, or none does.
 * @throws AgentRunError `temporarily_unavailable` when the Work Item could not be read.
 */
async function readSavedWorkItemPlacement(
  directoryId: string,
  teamId: string,
  workItemId: string,
  generation: WorkItemGeneration,
  correlationId: string | undefined,
): Promise<{
  /** Project the Work Item is in now, or undefined when it has none. */
  projectId: string | undefined
} | undefined> {
  try {
    const { issue } = await workItemDependencies.teamIssues.getTeamIssueDetail(
      directoryId, teamId, workItemId, { consistentIssueRead: true, includeEvents: false },
    )
    return isSameWorkItemGeneration(readWorkItemGeneration(issue), generation)
      ? { projectId: issue.assignedProjectId }
      : undefined
  } catch (error) {
    // The save has committed, so a Work Item deleted without a successor must not turn it into a 404.
    if (isTeamIssueNotFoundError(error)) return undefined
    console.error('The Work Item could not be read again after its AI cost limit was saved.', { correlationId, error })
    throw new AgentRunError(
      'temporarily_unavailable',
      'The result of the save cannot be confirmed right now. Retry the request with the same Idempotency-Key.',
    )
  }
}

/**
 * Builds the response for one Work Item's AI cost limit. Amounts are added only for a caller who may
 * see the Work Item's whole cost (ADR 0111); the others learn only whether a limit applies and
 * whether it was reached. A Work Item's own limit applies only while the Team sets a limit (ADR 0149).
 *
 * A mark and the runs both belong to the Work Item's creation generation, so a Work Item created under
 * the ID of a deleted one is never shown as limited by its predecessor's mark, and none of the
 * predecessor's runs is counted into the amount shown (ADR 0149).
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param generation - Creation generation of the Work Item.
 * @param settings - Team Agent settings.
 * @param row - The Work Item's cost limit row, if any.
 * @param seesAmounts - Whether the caller may see the Work Item's whole cost.
 * @param canManage - Whether the caller may change the Work Item's limit.
 * @param now - Time of the read of the cost.
 * @param correlationId - Correlation ID of the request, logged with a warning of the cost read.
 * @returns The response body.
 */
async function toWorkItemAgentCostLimitResponse(
  directoryId: string,
  teamId: string,
  workItemId: string,
  generation: WorkItemGeneration,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  row: WorkItemAgentCostLimit | undefined,
  seesAmounts: boolean,
  canManage: boolean,
  now: Date,
  correlationId: string | undefined,
): Promise<WorkItemAgentCostLimitResponse> {
  const effectiveLimit = settings.workItemCostLimitMicroUsd === undefined ? undefined : resolveWorkItemCostLimit(settings, row)
  const response: WorkItemAgentCostLimitResponse = {
    workItemId,
    workItemGeneration: generation,
    revision: row?.revision ?? 0,
    limited: isWorkItemCostLimitReached(row, effectiveLimit, generation),
    hasLimit: effectiveLimit !== undefined,
    canManage,
  }
  if (!seesAmounts) return response
  // The runs are read only while a limit applies, like the check before a start. The amount shown is
  // not cut at the limit, so a manager sees how far past it the cost went. Showing it never refuses:
  // a read the page budget stopped reports a lower bound instead of the retryable error a start gets,
  // and saves how far it read like a check, so each view and each check goes on from there.
  const spent = effectiveLimit === undefined
    ? undefined
    : await readWorkItemAgentCost(
      directoryId, teamId, workItemId, generation, Number.POSITIVE_INFINITY, now, undefined, undefined, correlationId,
    )
  return {
    ...response,
    amounts: {
      ...(settings.workItemCostLimitMicroUsd === undefined ? {} : { teamLimitMicroUsd: settings.workItemCostLimitMicroUsd }),
      ...(row?.limitMicroUsd === undefined ? {} : { workItemLimitMicroUsd: row.limitMicroUsd }),
      ...(effectiveLimit === undefined ? {} : { effectiveLimitMicroUsd: effectiveLimit }),
      ...(spent === undefined ? {} : { spentMicroUsd: spent.costMicroUsd, spentIsLowerBound: spent.unfinished || spent.runCapReached }),
    },
  }
}

/**
 * Reads one Work Item's AI cost limit for anyone who can see the Work Item (ADR 0149), a Workspace
 * guest included, like the Work Item's Run history. Only Work Item access authorizes it, so a guest
 * learns whether a limit applies and was reached, and never may change it.
 *
 * The answer is given only when the Work Item is still the creation, and still in the Project, that
 * the caller was authorized for once the row was read. The row's limit names no creation, so a Work Item
 * created again under the same ID could otherwise show its limit to a manager of the deleted one's
 * Project, and to anyone who sees it compare the deleted one's mark with the successor's limit, both
 * labeled with the deleted one's generation. A change answers the retryable error
 * instead of reading again here: such a change rarely falls inside one request, and the retry authorizes
 * the caller against the Work Item there is now, like any other read.
 *
 * @param principal - Viewer.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param correlationId - Correlation ID of the request, logged with every warning of the cost read.
 * @returns Whether a limit applies and was reached, the revision to save against, and the amounts
 * for a caller who may see the Work Item's cost.
 * @throws AgentRunError `not_found` when the caller may not see the Work Item, and
 * `temporarily_unavailable` when it was created again or moved to another Project during the read.
 */
export async function getWebWorkItemAgentCostLimit(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  correlationId?: string,
): Promise<WorkItemAgentCostLimitResponse> {
  const { projectId, generation } = await loadViewableWorkItemProject(principal, teamId, workItemId)
  const store = workItemDependencies.agentRuns
  const [settings, row, costAccess] = await Promise.all([
    store.getSettings(principal.directoryId, teamId),
    store.getWorkItemCostLimit(principal.directoryId, teamId, workItemId),
    readAgentRunCostAccess(principal, teamId),
  ])
  // Strongly consistent and after the row, so an unchanged Work Item shows the row was not yet a successor's.
  const current = await loadViewableWorkItemProject(principal, teamId, workItemId)
  if (current.projectId !== projectId || !isSameWorkItemGeneration(current.generation, generation)) {
    throw new AgentRunError(
      'temporarily_unavailable',
      'The Work Item changed while its AI cost limit was read. Retry the request.',
    )
  }
  const managesProject = costAccess.managesProject(projectId)
  // Resolved the way a save resolves it, the route's `work-items.write` grant included, so the panel
  // offers the change exactly when a save would pass.
  const canManage = managesProject && canWriteWorkItemAgentCostLimit(principal, teamId, projectId)
  return await toWorkItemAgentCostLimitResponse(
    principal.directoryId, teamId, workItemId, generation, settings, row, managesProject, canManage, new Date(),
    correlationId,
  )
}

/**
 * Builds the commit-time checks that the Work Item's Team and, when it has one, its Project are still
 * active, so a save authorized against the active directory cannot commit on an archived Team or
 * Project (ADR 0149).
 *
 * The directory reads those rows strongly and binds each to its own primary key, so the checks hold
 * even though the reads that authorize the save read the directory with eventual consistency: an
 * archive those reads missed is seen here and refuses the save as a missing Team or Project, and one
 * that commits afterwards cancels the save's transaction. Checking the rows themselves also keeps the
 * save clear of writes elsewhere in the Workspace, which a Workspace-wide revision would not.
 *
 * @param workspaceId - Workspace the Work Item belongs to.
 * @param teamId - Team that owns the Work Item.
 * @param projectId - Project the Work Item is in, or undefined when it has none.
 * @returns The Team's check, followed by the Project's check when the Work Item is in a Project.
 * @throws AgentRunError `temporarily_unavailable` when the directory cannot build the checks.
 * @throws ProjectDataError 404 when the Team or the Project is already archived or gone.
 */
async function createActiveWorkItemScopeConditionChecks(
  workspaceId: string,
  teamId: string,
  projectId: string | undefined,
): Promise<AgentRunTransactItem[]> {
  const { projectDirectory } = workspaceDependencies
  if (!projectDirectory.createActiveReferenceConditionChecks) {
    throw new AgentRunError(
      'temporarily_unavailable',
      'The Work Item\'s Team and Project cannot be verified right now. Retry the request.',
    )
  }
  try {
    return [...await projectDirectory.createActiveReferenceConditionChecks(workspaceId, teamId, projectId)]
  } catch (error) {
    if (isTransientActiveScopeReadFailure(error)) {
      throw new AgentRunError(
        'temporarily_unavailable',
        'The Work Item\'s Team and Project cannot be verified right now. Retry the request.',
      )
    }
    throw error
  }
}

/**
 * DynamoDB error names of a directory read that may pass when the save is sent again: throttling, a
 * timeout of the SDK, and an internal error of the service.
 */
const transientActiveScopeReadErrorCodes: ReadonlySet<string> = new Set([
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'ThrottlingException',
  'TimeoutError',
  'InternalServerError',
])

/**
 * Tells a failed read of the Work Item's Team and Project rows that a retry may pass from one that
 * settles the save, so the save answers the retryable `503` for the former instead of the shared
 * mapper's `502`. A directory read converts an SDK error without an HTTP status, as a timeout is, to a
 * `502` named after the SDK error, so only those names count. Any other failure, a `404` for an archived
 * or missing row, invalid directory data, or an unexpected error, is left to the shared mapper, which
 * logs it with its own code.
 *
 * @param error - Thrown value.
 * @returns True when the read failed in a way a retry may not repeat.
 */
function isTransientActiveScopeReadFailure(error: unknown): boolean {
  if (!(error instanceof ProjectDataError) || error.status === 404) return false
  return transientActiveScopeReadErrorCodes.has(error.code)
}

/**
 * Saves or removes one Work Item's own AI cost limit for a Workspace administrator, a Team manager,
 * or a manager of the Work Item's Project, with revision CAS, a replay receipt, and an audit event
 * (ADR 0149). Only the limit changes: the reached mark stays and stops applying by itself once the
 * effective limit rises above it. The body is validated only after the caller is authorized.
 *
 * A save made for an earlier creation of the Work Item under the same ID is refused as `conflict` before
 * anything is written, since the amount was meant for the Work Item that was deleted. A retry of a save
 * that committed before the Work Item was created again is answered with what that save committed, also
 * without writing, so the manager learns that it was saved.
 *
 * The save commits only while what authorized it still holds: the caller's membership and Enterprise
 * control, the Work Item's Team and, when it has one, its Project still being active, the Work Item's
 * Project and creation generation, and, for a save that sets a limit, the Team Agent settings the Team
 * limit was read from. Any of them changed meanwhile answers `conflict`, which asks the caller to reload
 * the limit and try again.
 *
 * Once the limit row was read after the save, the Work Item is read again, like in the read above. One
 * deleted since is reported as such. One moved to a Project the caller does not manage is answered without
 * amounts, which may already be those of that Project's managers. The read answers the retryable error for a
 * move instead; here that would report a committed save as failed, and a retry might no longer be allowed.
 *
 * @param principal - Manager.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param body - Untrusted request body.
 * @param auditContext - Audit context of the request.
 * @returns The Work Item's limit after the save, with amounts while the caller manages the Project it is in,
 * or only what the save committed when its Work Item was deleted since.
 */
export async function updateWebWorkItemAgentCostLimit(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  body: unknown,
  auditContext: MutationAuditContext,
): Promise<UpdateWorkItemAgentCostLimitResponse> {
  requireWorkspaceBusinessWrite(principal)
  const { projectId, assigneeUserId, generation } = await loadViewableWorkItemProject(principal, teamId, workItemId)
  const costAccess = await readAgentRunCostAccess(principal, teamId)
  // Only managing the Project is left to check: the route's `work-items.write` grant narrows the caller's
  // Project accesses to the Projects it is granted in, and the read above authorized the Work Item against
  // exactly those, so the Project read here is one whose Work Items the caller may write. A Work Item in a
  // Project the caller only manages is not readable for this route and answers `not_found`, like any other
  // Work Item the caller may not see.
  if (!costAccess.managesProject(projectId)) throw createWorkItemAgentCostLimitForbiddenError()
  const update = readUpdateWorkItemAgentCostLimitRequest(body)
  const store = workItemDependencies.agentRuns
  // A retry with the same Idempotency-Key replays the committed save instead of failing its revision check.
  const mutationKey = createHash('sha256')
    .update(`work-item-cost-limit\0${workItemId}\0${principal.userKey}\0${auditContext.idempotencyKeyHash}`)
    .digest('hex')
  const [settings, before] = await Promise.all([
    store.getSettings(principal.directoryId, teamId),
    store.getWorkItemCostLimit(principal.directoryId, teamId, workItemId),
  ])
  // Read after the Work Item and the Team settings, never beside them. The first send of this save may
  // still be running, and commit just before the change that would refuse this retry: a receipt read
  // earlier would miss that commit, and the refusal would tell the manager that nothing was saved. All of
  // these reads are strongly consistent, so a refusal below that found no receipt was not preceded by a
  // commit of this key (ADR 0149).
  const receipt = await store.getWorkItemCostLimitReceipt(principal.directoryId, teamId, mutationKey)
  // The Work Item read above authorized this save, but the manager typed the amount for the one they had
  // open. A Work Item deleted and created again under the same ID in between keeps the limit's revision,
  // so only its generation shows that it is another Work Item. Nothing past this point runs for it, so
  // its successor is never written to; a save that committed before the Work Item was replaced is answered
  // from its receipt, so a manager who lost the first answer can tell it was saved. The condition check
  // below holds the same generation until the save commits (ADR 0149).
  if (!isSameWorkItemGeneration(update.expectedWorkItemGeneration, generation)) {
    if (receipt !== undefined && isSameWorkItemCostLimitSave(receipt, workItemId, update)) {
      return toReplacedWorkItemSaveResponse(workItemId, update)
    }
    throw new AgentRunError(
      'conflict',
      'The Work Item was deleted and created again after its AI cost limit was read. Reload it before saving.',
      { pointer: '/expectedWorkItemGeneration' },
    )
  }
  // A Work Item's own limit only adjusts the Team limit, so without one it would never apply. Only a save
  // that may still commit is refused for it: a key that already committed one can commit nothing, so a
  // retry sent after the Team limit was removed replays what its save wrote instead of being refused a
  // change it never asks for again. The save below answers it from its receipt (ADR 0149).
  if (receipt === undefined && update.limitMicroUsd !== null && settings.workItemCostLimitMicroUsd === undefined) {
    throw new AgentRunError(
      'conflict',
      'The Team sets no AI cost limit per Work Item, so a Work Item limit would not apply. Set the Team limit first.',
      { pointer: '/limitMicroUsd' },
    )
  }
  const now = new Date()
  const activeScopeChecks = await createActiveWorkItemScopeConditionChecks(principal.directoryId, teamId, projectId)
  const auditPut = createMutationAuditEventPut(getConfiguredAuditTableName(), auditContext, {
    directoryId: principal.directoryId,
    eventType: 'work-item-cost-limit.updated',
    entityType: 'work-item-cost-limit',
    entityId: `team/${teamId}/work-item-cost-limit/${workItemId}`,
    action: 'updated',
    occurredAt: now.toISOString(),
    summary: update.limitMicroUsd === null
      ? 'The Work Item\'s own AI cost limit was removed, so the Team limit applies.'
      : 'The Work Item\'s own AI cost limit was set.',
    changes: [
      { field: 'limitMicroUsd', before: before?.limitMicroUsd ?? null, after: update.limitMicroUsd },
    ].filter((change) => change.before !== change.after),
    metadata: {
      adapter: 'work-item-cost-limit',
      teamId,
      issueId: workItemId,
      ...(projectId === undefined ? {} : { projectId }),
      beforeRevision: update.expectedRevision,
    },
  })
  const extraItems: AgentRunTransactItem[] = [
    // The caller's membership and Enterprise control must still hold when the limit commits.
    ...createPlanningCallerAuthorizationConditionChecks(principal, [], principal.principalKind !== 'service-account'),
    // Archiving the Work Item's Team or Project takes it out of the active directory the caller was
    // authorized against, yet neither the Work Item row, which keeps its Project, nor the membership and
    // Enterprise checks above show it. These checks name the Team row and, for a Work Item in a Project,
    // that Project's row, each by its own key, so an archive that commits while the save runs cancels
    // the save (ADR 0149). No check above names either row: the caller's Enterprise OrgUnit structure
    // check is the only other one on the directory table, and it names its own sidecar partition.
    ...activeScopeChecks,
    // The caller was authorized as a manager of this Project, so the Work Item must still be in it, and
    // must still be the creation they were authorized for: a Work Item deleted and created again under
    // the same ID while the save ran is another Work Item, whose limit this save would otherwise set and
    // whose mark it would otherwise place from a cost counted for its predecessor (ADR 0149).
    createWorkItemProjectConditionCheck(
      getTeamIssuesTableName(), principal.directoryId, teamId, workItemId, projectId, generation,
    ),
    // A Work Item's own limit only adjusts the Team limit, so a save that sets one commits only while the
    // Team settings it was read against still stand. Without this, a Team limit removed after the read
    // would leave a Work Item limit and a receipt that cannot apply (ADR 0149). A Team that saved no
    // settings has no limit either, so the guard above already refused such a save, unless its key already
    // committed one. The receipt is written with `attribute_not_exists`, so no request whose key already
    // has a receipt commits, whatever this check reads: the same change is replayed from the receipt, and
    // a different change is refused as a reused key.
    ...(update.limitMicroUsd === null ? [] : store.createSettingsRevisionChecks(principal.directoryId, teamId, settings)),
    ...(auditPut ? [auditPut] : []),
  ]
  const saved = await store.saveWorkItemCostLimit(
    principal.directoryId, teamId, workItemId, update, principal.userKey, now, mutationKey, extraItems,
  )
  // A limit lowered to the cost already spent marks the Work Item now, as the next start would, so
  // agents skip it and the response reports it. The mark announces itself like any other new mark, and
  // stands on the compare-and-set of the generation the check reads, so it counts only this Work Item's
  // own runs and replaces a predecessor's mark instead of moving it up (ADR 0149). A check still
  // counting places no mark and tells nobody, and the save still succeeds: the next start, resume, take
  // over, or report reads on and places the mark once the count reaches the limit.
  let check: WorkItemAgentCostLimitCheck = 'under'
  try {
    // Only the comparison matters here: the save commits before the check, so no commit of this
    // request is bound by the ranges the cost was added up over.
    check = (await markWorkItemAgentCostLimitWhenReached(
      principal.directoryId, teamId, { workItemId, generation, projectId, assigneeUserId }, settings, now,
      undefined, undefined, auditContext.correlationId,
    )).check
  } catch (error) {
    // The limit is saved; the next start, resume, take over, or report places the mark instead.
    console.warn('The AI cost limit mark could not be checked after a save.', {
      correlationId: auditContext.correlationId, errorName: error instanceof Error ? error.name : typeof error,
    })
  }
  // A mark placed now, or by a concurrent check, is not in the saved row, so the row is read again.
  const marked = check === 'newly-reached' || check === 'reached'
  const row = marked ? await store.getWorkItemCostLimit(principal.directoryId, teamId, workItemId) ?? saved : saved
  // The Work Item may have been deleted, and created again, since it was read above: after the commit, or at
  // any time for a replay, which commits none of the condition checks. The row's revision does not tell,
  // because a deletion leaves the row as it is and a successor's save only raises the revision. The save is
  // then answered alone, like a retry that arrives later, so the manager learns where it went (ADR 0149).
  const placement = await readSavedWorkItemPlacement(
    principal.directoryId, teamId, workItemId, generation, auditContext.correlationId,
  )
  if (placement === undefined) return toReplacedWorkItemSaveResponse(workItemId, update)
  const managesProject = costAccess.managesProject(placement.projectId)
  return await toWorkItemAgentCostLimitResponse(
    principal.directoryId, teamId, workItemId, generation, settings, row, managesProject,
    managesProject && canWriteWorkItemAgentCostLimit(principal, teamId, placement.projectId), now, auditContext.correlationId,
  )
}
