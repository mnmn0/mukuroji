import {
  DEFAULT_WORK_ITEM_PARENT_COMPLETION_POLICY,
  describeWorkItemCompletionGate,
  evaluateWorkItemCompletionGate,
  getWorkItemCompletionGateRequirement,
  hasWorkItemCompletionGateConditions,
  isWorkItemHierarchyClosedCategory,
  needsWorkItemCompletionGateApprovals,
  needsWorkItemCompletionGatePullRequests,
  readWorkItemCompletionGatePullRequests,
  FILE_APPROVAL_REVIEWER_CANDIDATE_SCAN_LIMIT,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  type ApprovalSummary,
  type EnterprisePermissionId,
  type FileApprovalReviewerCandidate,
  type FileApprovalReviewerCandidates,
  type ResolvedWorkItemConfiguration,
  type WorkItemAcceptanceCriterion,
  type WorkItemCompletionGateApprovalCounts,
  type WorkItemCompletionGateConditionStatus,
  type WorkItemCompletionGateOverrideRecord,
  type WorkItemCompletionGateConditionId,
  type WorkItemCompletionGatePullRequests,
  type WorkItemConfiguration,
  type WorkflowStatusCategory,
} from '@mukuroji/contracts'
import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { type WorkItemDependencies } from '../../app/composition/app-dependencies'
import { CognitoServiceError } from '../../modules/authentication'
import { ProjectDataError } from '../../modules/directory'
import {
  applyWorkItemStatusTransitionToActualDates,
  createWorkItemRelationGraphRevisionConditionCheck,
  createWorkItemNotificationScheduleUpdate,
  createWorkItemRevisionConditionCheck,
  isTeamIssueNotFoundError,
  readAssignedProjectId,
  workItemScheduleInstantToLocalDate,
  type TeamIssueResponseItem,
  type UpdateTeamIssueRequestBody,
} from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import {
  FILE_APPROVAL_MAX_REVIEWERS,
  FileProofingError,
  type ApprovalSummaryFence,
  type PendingWorkItemApprovalCompletionTransition,
  type ListReviewerApprovalsOptions,
  type ReviewerApprovalPage,
} from '../../modules/files/file-proofing'
import {
  WorkItemCompletionGateError,
  WorkItemConfigurationError,
  WorkflowRuleError,
  assertWorkflowRules,
  assertWorkItemTypeChangeResolution,
  assertWorkflowTransitionAllowed,
  createWorkItemConfigurationGuardConditionChecks,
  normalizeCustomFieldValues,
  previewWorkItemTypeChange,
  resolveWorkItemType,
  resolveWorkItemTypeWorkflow,
  resolveWorkflowStatus,
  type WorkItemConfigurationTransactionItems,
} from '../../modules/work-items/work-item-configuration'
import {
  ambientAutomationActionExecutorDependencies,
  type AutomationActionExecutorDependencies,
  workItemDependencies,
} from './app-dependencies'
import { readWorkItemArtifactStatuses, verifyWorkItemArtifactStatusesNow } from './agent-run-artifact-status-access'
import { toCognitoDirectoryErrorResponse } from './enterprise-access'
import { readJson } from './http'
import {
  canMemberViewWorkItemScope,
  createMemberWorkItemVisibilityReads,
  type MemberWorkItemVisibilityScope,
} from './member-work-item-visibility'
import { loadProjectFileProofingContext } from './collaboration-access'
import { toProjectDataErrorResponse, type WorkspacePrincipal } from './project-access'
import { isRecord } from './value-guards'
import { readAcceptanceCriteriaChange } from './work-item-acceptance-criteria'
import { getTeamIssuesTableName, loadAuthorizedTeamIssue } from './work-item-access'
import {
  createWorkItemTypeRelationConfigurationTransactionItems,
  createWorkflowRuleWorkItemState,
  getWorkItemConfigurationTableName,
  readWorkItemTypeChangeResolution,
  requireActiveCustomFieldPeople,
  resolveWorkflowRuleActor,
  withWorkflowRoleConditionChecks,
  type WorkflowRulePrincipal,
  acceptanceCriterionMarkerOf,
} from './work-item-configuration'
import { toWorkspaceAccessErrorResponse } from './workspace-access'

/**
 * Requires every approval reviewer to be active and able to view the target Work Item.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param teamId - Owning Team identifier.
 * @param assignedProjectId - Optional assigned Project identifier.
 * @param reviewerMemberKeys - Normalized reviewer member keys.
 * @param dependencies - Ports used for membership and access checks.
 * @returns Active reviewer membership records.
 */
export async function requireApprovalReviewers(
  workspaceId: string,
  teamId: string,
  assignedProjectId: string | undefined,
  reviewerMemberKeys: readonly string[],
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
) {
  return await requireReviewersWithScopeAccess(
    createWorkItemFileApprovalReviewerScope(workspaceId, teamId, assignedProjectId),
    reviewerMemberKeys,
    (memberKey) => assignedProjectId
      ? `Reviewer "${memberKey}" cannot view the assigned project.`
      : `Reviewer "${memberKey}" cannot view the Work Item team.`,
    dependencies,
  )
}

/**
 * Requires every reviewer of a Project file approval to be active and to hold
 * {@link PROJECT_FILE_APPROVAL_REVIEWER_PERMISSIONS} on the Project, as
 * {@link listApprovalReviewerCandidates} offers them.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project that holds the file.
 * @param reviewerMemberKeys - Normalized reviewer member keys.
 * @param dependencies - Ports used for membership and access checks.
 * @returns Active reviewer membership records.
 */
export async function requireProjectFileApprovalReviewers(
  workspaceId: string,
  teamId: string,
  projectId: string,
  reviewerMemberKeys: readonly string[],
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
) {
  return await requireReviewersWithScopeAccess(
    createProjectFileApprovalReviewerScope(workspaceId, teamId, projectId),
    reviewerMemberKeys,
    (memberKey) => `Reviewer "${memberKey}" cannot review the Project files.`,
    dependencies,
  )
}

/**
 * Lists the active Workspace members who can be named as reviewers of a file approval on the
 * scope, so the request form offers reviewers without reading the Workspace member list. Build
 * the scope with {@link createProjectFileApprovalReviewerScope} or
 * {@link createWorkItemFileApprovalReviewerScope}, the same scopes the create endpoints check, so
 * a listed member is never refused when the request is created.
 *
 * A guest candidate still needs a guest-shared file, which the create endpoint checks against
 * the chosen file.
 *
 * @remarks
 * Each member costs a membership read and an access read, so one page checks at most
 * {@link FILE_APPROVAL_REVIEWER_CANDIDATE_SCAN_LIMIT} active members, in member-key
 * order and with bounded concurrency. When more remain, the page carries a cursor to read on.
 * The cursor is the position in the ordered member list plus a fingerprint of that list, so it
 * names no member, and a page read after the list changed is refused with `409` instead of
 * skipping a member.
 * @param scope - Project or Work Item scope and the permissions a reviewer needs on it.
 * @param cursor - Cursor a previous page returned, or undefined for the first page.
 * @param dependencies - Ports used for membership and access checks.
 * @returns The reviewer candidates of the page, and the cursor of the next page.
 * @throws FileProofingError `400` for a malformed cursor, and `409` when the member list changed
 *   since the cursor was issued.
 */
export async function listApprovalReviewerCandidates(
  scope: MemberWorkItemVisibilityScope,
  cursor: string | undefined,
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
): Promise<FileApprovalReviewerCandidates> {
  const { workspaceId } = scope
  const position = readReviewerCandidateCursor(cursor)
  const visibilityReads = createMemberWorkItemVisibilityReads(workspaceId, dependencies)
  const activeMembers = (await dependencies.workspaceAccess.listActiveMembers(workspaceId))
    .filter((member) => member.status === 'active')
    .sort((left, right) => left.memberKey.localeCompare(right.memberKey))
  const listVersion = createReviewerCandidateListVersion(activeMembers)
  // A position only means the same member when the list has not changed since the first page,
  // so a changed list makes the caller start over instead of silently skipping a member.
  if (position !== undefined && position.listVersion !== listVersion) {
    throw new FileProofingError(
      409,
      'ReviewerCandidatesChanged',
      'The member list changed while the reviewer candidates were read. Read them again from the first page.',
    )
  }
  const offset = position?.offset ?? 0
  const end = offset + FILE_APPROVAL_REVIEWER_CANDIDATE_SCAN_LIMIT
  const checkedMembers = activeMembers.slice(offset, end)
  const reviewers: FileApprovalReviewerCandidate[] = []
  for (
    let start = 0;
    start < checkedMembers.length;
    start += APPROVAL_REVIEWER_CHECK_CONCURRENCY
  ) {
    const batch = checkedMembers.slice(
      start,
      start + APPROVAL_REVIEWER_CHECK_CONCURRENCY,
    )
    const decisions = await Promise.all(batch.map((member) =>
      canMemberViewWorkItemScope(member, scope, dependencies, visibilityReads)
    ))
    for (const [index, member] of batch.entries()) {
      if (!decisions[index]) continue
      reviewers.push({
        memberKey: member.memberKey,
        email: member.email,
        ...(member.name?.trim() ? { name: member.name.trim() } : {}),
      })
    }
  }
  return {
    reviewers,
    ...(activeMembers.length > end ? { nextCursor: `${end}.${listVersion}` } : {}),
  }
}

/**
 * Fingerprints the ordered active member keys, so a cursor can tell whether its position still
 * points into the same list.
 *
 * @param members - Active members in member-key order.
 * @returns A short hex digest of the member keys.
 */
function createReviewerCandidateListVersion(members: readonly { memberKey: string }[]): string {
  const hash = createHash('sha256')
  for (const member of members) hash.update(`${member.memberKey}\0`)
  return hash.digest('hex').slice(0, 16)
}

/**
 * Reads the member-list position and list version a reviewer candidate cursor carries.
 *
 * @param cursor - Untrusted cursor from the query string.
 * @returns The position and the list version it belongs to, or undefined for the first page.
 * @throws FileProofingError `400` when the cursor is malformed.
 */
function readReviewerCandidateCursor(
  cursor: string | undefined,
): { offset: number; listVersion: string } | undefined {
  if (cursor === undefined) return undefined
  const match = /^(0|[1-9][0-9]{0,6})\.([0-9a-f]{16})$/.exec(cursor)
  if (!match?.[1] || !match[2]) {
    throw new FileProofingError(400, 'InvalidReviewerCandidateCursor', 'The reviewer candidate cursor is invalid.')
  }
  return { offset: Number(match[1]), listVersion: match[2] }
}

/**
 * Builds the scope one Work Item approval reviewer is checked against, so the candidate list and
 * the create-time validation cannot drift apart. The reviewer sees the Work Item with the file,
 * so they need `work-items.read` as well as `files.read`, and the decision endpoint requires
 * `files.approve`, so a member who could not decide is never offered or accepted.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param teamId - Owning Team identifier.
 * @param assignedProjectId - Project the Work Item is assigned to, if any.
 * @returns The Work Item's Team or Project scope and the permissions a reviewer needs on it.
 */
export function createWorkItemFileApprovalReviewerScope(
  workspaceId: string,
  teamId: string,
  assignedProjectId: string | undefined,
): MemberWorkItemVisibilityScope {
  return {
    workspaceId,
    teamId,
    ...(assignedProjectId ? { assignedProjectId } : {}),
    permissions: ['work-items.read', 'files.read', 'files.approve'],
  }
}

/**
 * Builds the scope one Project file approval reviewer is checked against, so the candidate list
 * and the create-time validation cannot drift apart.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project that holds the file.
 * @returns The Project scope and the permissions a reviewer needs on it.
 */
export function createProjectFileApprovalReviewerScope(
  workspaceId: string,
  teamId: string,
  projectId: string,
): MemberWorkItemVisibilityScope {
  return {
    workspaceId,
    teamId,
    assignedProjectId: projectId,
    permissions: PROJECT_FILE_APPROVAL_REVIEWER_PERMISSIONS,
  }
}

/**
 * Permissions a Project file approval reviewer holds on the Project. The decision endpoint
 * requires `files.approve`, so a member who could not decide is never offered or accepted. The
 * approval shows no Work Item, so `work-items.read` is not required.
 */
const PROJECT_FILE_APPROVAL_REVIEWER_PERMISSIONS: readonly EnterprisePermissionId[] = [
  'files.read',
  'files.approve',
]

/** Reviewer candidate checks run at once; each makes a directory and an access lookup. */
const APPROVAL_REVIEWER_CHECK_CONCURRENCY = 8

/**
 * Requires every reviewer to be an active member holding the given permissions on the scope.
 *
 * @param scope - Team or Project scope and the permissions each reviewer needs on it.
 * @param reviewerMemberKeys - Normalized reviewer member keys.
 * @param deniedMessage - Builds the message of a reviewer who lacks access.
 * @param dependencies - Ports used for membership and access checks.
 * @returns Active reviewer membership records.
 * @throws FileProofingError `409` for an inactive reviewer or one without access.
 */
async function requireReviewersWithScopeAccess(
  scope: MemberWorkItemVisibilityScope,
  reviewerMemberKeys: readonly string[],
  deniedMessage: (memberKey: string) => string,
  dependencies: AutomationActionExecutorDependencies,
) {
  const visibilityReads = createMemberWorkItemVisibilityReads(scope.workspaceId, dependencies)
  return await Promise.all(reviewerMemberKeys.map(async (memberKey) => {
    const member = await dependencies.workspaceAccess.getActiveMember(
      scope.workspaceId,
      memberKey,
    )
    if (!member) {
      throw new FileProofingError(
        409,
        'ApprovalReviewerInactive',
        `Reviewer "${memberKey}" is not an active Workspace member.`,
      )
    }
    if (!await canMemberViewWorkItemScope(member, scope, dependencies, visibilityReads)) {
      throw new FileProofingError(409, 'ApprovalReviewerAccessDenied', deniedMessage(memberKey))
    }
    return member
  }))
}

/**
 * Validates and normalizes the reviewer member keys of an approval request body.
 *
 * @param value - Untrusted `reviewerMemberKeys` value.
 * @returns Lower-cased, de-duplicated reviewer keys.
 * @throws FileProofingError `400 InvalidApprovalReviewers` for a missing, malformed, or too long list.
 */
export function normalizeApprovalReviewerMemberKeys(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > FILE_APPROVAL_MAX_REVIEWERS ||
    value.some((memberKey) => typeof memberKey !== 'string' || !memberKey.trim() || memberKey.length > 320)
  ) {
    throw new FileProofingError(400, 'InvalidApprovalReviewers', 'Approval reviewers are required.')
  }
  const reviewerMemberKeys = [...new Set(
    value.flatMap((memberKey) => typeof memberKey === 'string' ? [memberKey.trim().toLowerCase()] : []),
  )]
  if (reviewerMemberKeys.length > FILE_APPROVAL_MAX_REVIEWERS) {
    throw new FileProofingError(400, 'InvalidApprovalReviewers', 'Too many approval reviewers.')
  }
  return reviewerMemberKeys
}

/**
 * Lists reviewer approvals after current Work Item or Project authorization checks.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param options - Reviewer projection cursor and requested authorized result limit.
 * @param sourcePageBudget - Optional shared raw-port page budget decremented by each source read.
 * @returns Current authorized approvals and the next unconsumed source cursor when present.
 */
export async function listAuthorizedReviewerApprovals(
  principal: WorkspacePrincipal,
  options: ListReviewerApprovalsOptions,
  sourcePageBudget?: { remaining: number },
): Promise<ReviewerApprovalPage> {
  const limit = options.limit ?? 50
  const approvals: ReviewerApprovalPage['approvals'] = []
  let cursor = options.cursor
  const visitedCursors = new Set<string>()

  do {
    if (sourcePageBudget !== undefined && sourcePageBudget.remaining <= 0) break
    const page = await workItemDependencies.fileProofing.listReviewerApprovals(
      principal.directoryId,
      {
        memberKey: principal.userKey,
        guest: principal.workspaceRole === 'guest',
        canWrite: false,
        canManage: false,
      },
      {
        ...(cursor ? { cursor } : {}),
        limit: limit - approvals.length,
      },
    )
    if (sourcePageBudget !== undefined) sourcePageBudget.remaining -= 1
    const authorized = await Promise.all(page.approvals.map(async (approval) => {
      if (!approval.teamId || (!approval.issueId && !approval.projectId)) {
        return undefined
      }
      try {
        if (approval.issueId) {
          await loadAuthorizedTeamIssue(
            principal,
            approval.teamId,
            approval.issueId,
            'viewer',
          )
        } else if (approval.projectId) {
          await loadProjectFileProofingContext(principal, approval.teamId, approval.projectId)
        }
        return approval
      } catch (error) {
        if (isReviewerApprovalAuthorizationMiss(error)) {
          return undefined
        }
        throw error
      }
    }))
    approvals.push(...authorized.filter((approval) => approval !== undefined))

    if (page.nextCursor && (page.nextCursor === cursor || visitedCursors.has(page.nextCursor))) {
      throw new FileProofingError(
        503,
        'ReviewerApprovalCursorStalled',
        'Reviewer approvals could not advance to the next page.',
      )
    }
    if (cursor) {
      visitedCursors.add(cursor)
    }
    cursor = page.nextCursor
  } while (
    approvals.length < limit &&
    cursor &&
    (sourcePageBudget === undefined || sourcePageBudget.remaining > 0)
  )

  return {
    approvals,
    ...(cursor ? { nextCursor: cursor } : {}),
  }
}

function isReviewerApprovalAuthorizationMiss(error: unknown) {
  return (error instanceof ProjectDataError || isRecord(error)) &&
    (error.status === 403 || error.status === 404)
}

/**
 * Reads a file proofing JSON object body.
 *
 * @param request - Request whose body is read.
 * @returns The parsed object body.
 */
export async function readFileProofingJson<T>(request: { json: () => Promise<unknown> }) {
  const body = await readJson<unknown>(request)
  if (!isRecord(body)) {
    throw new FileProofingError(
      400,
      'InvalidFileProofingInput',
      'A JSON object request body is required.',
    )
  }
  return body as T
}

/**
 * Converts file proofing failures into an HTTP error response.
 *
 * @param c - Hono request context.
 * @param error - Error raised by the operation.
 * @returns The HTTP error response.
 */
export function toFileProofingErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) {
    return toCognitoDirectoryErrorResponse(c, error)
  }
  if (error instanceof WorkspaceAccessError) {
    return toWorkspaceAccessErrorResponse(c, error)
  }
  if (error instanceof ProjectDataError) {
    return toProjectDataErrorResponse(c, error)
  }
  if (error instanceof WorkItemCompletionGateError) {
    // An approval decision that would complete the Work Item reports the Gate like a Work Item update.
    return c.json(error.toResponseBody(), 409)
  }
  if (error instanceof WorkflowRuleError) {
    // An approval decision that changes the status reports workflow rules like a Work Item update.
    return c.json(error.toResponseBody(), error.status === 403 ? 403 : 409)
  }
  if (!(error instanceof FileProofingError)) {
    console.error(error)
    return c.json({ message: 'File proofing data is unavailable.' }, 502)
  }
  if (error.status >= 500) {
    console.error(error)
  }
  const status = error.status === 400 ||
    error.status === 403 ||
    error.status === 404 ||
    error.status === 409 ||
    error.status === 410 ||
    error.status === 413 ||
    error.status === 415 ||
    error.status === 422 ||
    error.status === 423 ||
    error.status === 503
    ? error.status
    : 502

  return c.json({
    code: error.code,
    message: error.message,
    ...error.fileTypeRejection,
  }, status)
}

/** File approval mutation が canonical Work Item だけを対象にすることを保証します。 */
export function requireCanonicalFileProofingWorkItem(
  workItem: TeamIssueResponseItem | undefined,
) {
  if (!workItem) {
    throw new FileProofingError(
      404,
      'WorkItemNotFound',
      'Work Item was not found.',
    )
  }
  return workItem
}

/**
 * Resolves an approval completion transition against current workflow state, when an approval
 * decision is about to apply it.
 *
 * The Team's parent completion policy applies here, because this is when the status changes.
 *
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Owning Team identifier.
 * @param workItem - Canonical Work Item being approved.
 * @param completionTransition - Requested target workflow status.
 * @param rulePrincipal - Who decides the approval, for the workflow's transition actor roles.
 * @param dependencies - Ports used to read workflow configuration.
 * @returns A transaction-ready completion transition snapshot.
 */
export function resolveFileApprovalCompletionTransition(
  directoryId: string,
  teamId: string,
  workItem: ReturnType<typeof requireCanonicalFileProofingWorkItem>,
  completionTransition: string,
  rulePrincipal: WorkflowRulePrincipal,
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
) {
  return resolveCompletionTransition(directoryId, teamId, workItem, completionTransition, dependencies, rulePrincipal)
}

/**
 * Checks that an approval request may name a completion transition.
 *
 * Requesting an approval does not change the status, so open children do not block it; the
 * parent completion policy is checked when the decision applies the transition.
 *
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Owning Team identifier.
 * @param workItem - Canonical Work Item being approved.
 * @param completionTransition - Requested target workflow status.
 * @param dependencies - Ports used to read workflow configuration.
 * @throws FileProofingError when the status is unknown or the transition is not allowed.
 */
export async function validateFileApprovalCompletionTransition(
  directoryId: string,
  teamId: string,
  workItem: ReturnType<typeof requireCanonicalFileProofingWorkItem>,
  completionTransition: string,
  dependencies: AutomationActionExecutorDependencies =
    ambientAutomationActionExecutorDependencies,
): Promise<void> {
  // Requesting an approval changes no status, so the workflow rules are judged at the decision.
  await resolveCompletionTransition(directoryId, teamId, workItem, completionTransition, dependencies, undefined)
}

/**
 * Resolves an approval completion transition against current workflow state.
 *
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Owning Team identifier.
 * @param workItem - Canonical Work Item being approved.
 * @param completionTransition - Requested target workflow status.
 * @param dependencies - Ports used to read workflow configuration.
 * @param decider - Who decides the approval when the decision applies the transition; `undefined`
 *   when an approval request only names it.
 * @returns A transaction-ready completion transition snapshot.
 */
async function resolveCompletionTransition(
  directoryId: string,
  teamId: string,
  workItem: ReturnType<typeof requireCanonicalFileProofingWorkItem>,
  completionTransition: string,
  dependencies: AutomationActionExecutorDependencies,
  decider: WorkflowRulePrincipal | undefined,
) {
  // The decision is when the status changes, so open children and workflow rules apply only then.
  const applyParentCompletionPolicy = decider !== undefined
  try {
    const resolved = await dependencies.workItemConfigurations.getTeamConfiguration(
      directoryId,
      teamId,
    )
    const currentStatus = resolveWorkflowStatus(
      resolved.configuration,
      workItem.workflowStatusId,
      workItem.workItemTypeId,
    )
    const nextStatus = resolveWorkflowStatus(
      resolved.configuration,
      completionTransition,
      workItem.workItemTypeId,
    )
    assertWorkflowTransitionAllowed(
      resolved.configuration,
      currentStatus.workflowStatusId,
      nextStatus.workflowStatusId,
      workItem.workItemTypeId,
    )
    if (decider) {
      assertWorkflowRules(resolved.configuration, {
        workItemTypeId: workItem.workItemTypeId,
        projectId: workItem.assignedProjectId,
        fromStatusId: currentStatus.workflowStatusId,
        toStatusId: nextStatus.workflowStatusId,
        actor: resolveWorkflowRuleActor(decider, workItem, workItem.assignedProjectId),
        state: () => createWorkflowRuleWorkItemState(
          workItem.schedule,
          workItem.acceptanceCriteria?.length ?? 0,
          workItem.customFieldValues,
        ),
      })
    }
    // The approval being decided is still stored as pending, so it is counted as approved here.
    // Its decision updates the approval counts, so the counts the Gate judged are required by that
    // update rather than by a separate condition check on the same row.
    const gateFence = applyParentCompletionPolicy
      ? await assertWorkItemCompletionGate(
        directoryId,
        teamId,
        workItem,
        nextStatus.statusCategory,
        resolved.configuration,
        workItem.acceptanceCriteria ?? [],
        dependencies,
        {
          adjustApprovals: (summary) => ({
            pendingCount: Math.max(0, summary.pendingCount - 1),
            approvedCount: summary.approvedCount + 1,
            changesRequestedCount: summary.changesRequestedCount,
          }),
        },
      )
      : {}
    // A report naming another pull request after the Gate read the reports fails the decision too.
    const guardConditionChecks = createWorkItemConfigurationGuardConditionChecks(
      getWorkItemConfigurationTableName(),
      directoryId,
      teamId,
      resolved,
    ).concat(gateFence.pullRequestReportCheck ? [gateFence.pullRequestReportCheck] : [])
    // An approval that completes a parent follows the Team's completion policy like any update.
    const childCompletionConditionChecks = applyParentCompletionPolicy
      ? await prepareParentCompletionConditionChecks(
          directoryId,
          teamId,
          workItem,
          nextStatus.statusCategory,
          resolved.configuration,
          dependencies,
          true,
          // The pull request report fence is reserved outside the budget, so it never costs the
          // children their revision fences.
          guardConditionChecks.length - (gateFence.pullRequestReportCheck ? 1 : 0),
        )
      : []
    return {
      workflowStatusId: nextStatus.workflowStatusId,
      statusCategory: nextStatus.statusCategory,
      workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
      expectedRevision: workItem.revision,
      actualDates: applyWorkItemStatusTransitionToActualDates(
        {
          ...(workItem.actualStartDate ? { actualStartDate: workItem.actualStartDate } : {}),
          ...(workItem.actualEndDate ? { actualEndDate: workItem.actualEndDate } : {}),
        },
        workItem.statusCategory,
        nextStatus.statusCategory,
        workItemScheduleInstantToLocalDate(new Date(), workItem.schedule.calendarPolicy),
      ),
      configurationConditionChecks: guardConditionChecks.concat(childCompletionConditionChecks),
      notificationSchedule: createWorkItemNotificationScheduleUpdate(directoryId, teamId, workItem.id, {
        archivedAt: workItem.archivedAt,
        statusCategory: nextStatus.statusCategory,
        dueDate: workItem.dueDate,
      }),
      ...(gateFence.observedApprovals ? { expectedApprovalSummary: gateFence.observedApprovals } : {}),
    }
  } catch (error) {
    // The Gate's and workflow rules' unmet conditions are part of their responses, so they keep their types.
    if (error instanceof WorkItemCompletionGateError || error instanceof WorkflowRuleError) throw error
    if (error instanceof WorkItemConfigurationError) {
      throw new FileProofingError(error.status, error.code, error.message, { cause: error })
    }
    throw error
  }
}

/**
 * Checks whether an approval summary contains any approval.
 *
 * @param summary - Approval summary.
 * @returns `true` when at least one approval exists.
 */
export function hasApprovalSummaryContent(summary: ApprovalSummary) {
  return summary.pendingCount + summary.approvedCount + summary.rejectedCount +
    summary.changesRequestedCount > 0
}

/**
 * Prepares a Work Item update against the resolved Work Item configuration.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the resource.
 * @param current - Current Work Item.
 * @param input - Request input.
 * @param resolved - Resolved Work Item configuration.
 * @param rulePrincipal - Who makes the change, for the workflow's transition actor roles.
 * @param options - Optional dependency overrides for relation validation and the approval read,
 *   acceptance criterion marks a caller sends outside `input`, and the reason of a completion Gate
 *   override the caller has already authorized as a manager's.
 * @returns The validated update and its configuration transaction items, with
 *   `completionGateOverridden` when the override let a blocked completion through.
 * @throws WorkItemCompletionGateError when the change completes the Work Item while a required
 *   completion Gate condition is unmet and no override was given.
 * @throws WorkflowRuleError when the actor may not make the status change, or a field the target
 *   status requires is empty.
 * @throws WorkItemConfigurationError with a 4xx status when the update fails validation, such as a
 *   required custom field left empty, and with a 409 or 5xx status for a revision conflict or a
 *   configuration that cannot be read.
 */
export async function prepareConfiguredUpdateWorkItem(
  directoryId: string,
  teamId: string,
  current: TeamIssueResponseItem,
  input: UpdateTeamIssueRequestBody,
  resolved: ResolvedWorkItemConfiguration,
  rulePrincipal: WorkflowRulePrincipal,
  options: {
    relationDependencies?: Pick<WorkItemDependencies, 'teamIssues' | 'workItemConfigurations'> &
      Partial<Pick<WorkItemDependencies, 'fileProofing' | CompletionGatePullRequestStore>>
    acceptanceCriteriaMarks?: unknown
    completionGateOverrideReason?: string
  } = {},
): Promise<UpdateTeamIssueRequestBody> {
  const currentWorkItemType = resolveWorkItemType(
    resolved.configuration,
    current.workItemTypeId,
    { allowArchived: true },
  )
  const requestedWorkItemTypeId = 'workItemTypeId' in input
    ? input.workItemTypeId
    : currentWorkItemType.id
  const targetWorkItemType = resolveWorkItemType(
    resolved.configuration,
    requestedWorkItemTypeId,
    { allowArchived: true },
  )
  const currentWorkflowStatus = resolveWorkflowStatus(
    resolved.configuration,
    current.workflowStatusId,
    currentWorkItemType.id,
  )
  const currentWorkflow = resolveWorkItemTypeWorkflow(
    resolved.configuration,
    currentWorkItemType.id,
    { allowArchived: true },
  )
  const typeChanged = currentWorkItemType.id !== targetWorkItemType.id
  if (typeChanged && targetWorkItemType.status === 'archived') {
    resolveWorkItemType(resolved.configuration, targetWorkItemType.id)
  }
  const typeChangeResolution = readWorkItemTypeChangeResolution(input.typeChangeResolution)
  const typeChangePreview = typeChanged
    ? previewWorkItemTypeChange(
        resolved.configuration,
        currentWorkItemType.id,
        current.workflowStatusId,
        current.customFieldValues,
        targetWorkItemType.id,
        'assignedProjectId' in input
          ? readAssignedProjectId(input.assignedProjectId) ?? undefined
          : current.assignedProjectId,
        current.revision,
      )
    : undefined
  const requestedWorkflowStatusId = typeChangePreview
    ? assertWorkItemTypeChangeResolution(
        typeChangePreview,
        typeChangeResolution,
        input.workflowStatusId ?? (
          typeChangePreview.invalidWorkflowStatusId === undefined
            ? currentWorkflowStatus.workflowStatusId
            : undefined
        ),
      )
    : input.workflowStatusId ?? currentWorkflowStatus.workflowStatusId
  const nextWorkflowStatus = resolveWorkflowStatus(
    resolved.configuration,
    requestedWorkflowStatusId,
    targetWorkItemType.id,
  )
  const targetWorkflow = resolveWorkItemTypeWorkflow(
    resolved.configuration,
    targetWorkItemType.id,
    { allowArchived: true },
  )
  if (!typeChanged || currentWorkflow.id === targetWorkflow.id) {
    assertWorkflowTransitionAllowed(
      resolved.configuration,
      currentWorkflowStatus.workflowStatusId,
      nextWorkflowStatus.workflowStatusId,
      targetWorkItemType.id,
    )
  }
  const projectId = 'assignedProjectId' in input
    ? readAssignedProjectId(input.assignedProjectId) ?? undefined
    : current.assignedProjectId
  const existingValues = typeChangePreview
    ? Object.fromEntries(Object.entries(current.customFieldValues).filter(([fieldId]) =>
        !typeChangePreview.lostCustomFieldIds.includes(fieldId),
      ))
    : current.customFieldValues
  const inputWithoutTypeChangeResolution = { ...input }
  delete inputWithoutTypeChangeResolution.typeChangeResolution
  // Only an authorized caller's option records an override; a body field never does.
  delete inputWithoutTypeChangeResolution.completionGateOverride
  delete inputWithoutTypeChangeResolution.completionGateOverridden
  if (
    typeChangePreview &&
    isRecord(inputWithoutTypeChangeResolution.customFieldValues)
  ) {
    inputWithoutTypeChangeResolution.customFieldValues = Object.fromEntries(
      Object.entries(inputWithoutTypeChangeResolution.customFieldValues).filter(([fieldId]) =>
        !typeChangePreview.lostCustomFieldIds.includes(fieldId),
      ),
    )
  }
  const customFieldValues = normalizeCustomFieldValues(
    resolved.configuration,
    inputWithoutTypeChangeResolution.customFieldValues,
    {
      allowRequiredMissing:
        currentWorkflowStatus.statusCategory === 'backlog' &&
        nextWorkflowStatus.statusCategory === 'backlog',
      mode: 'update',
      existingValues,
      projectId,
      workItemTypeId: targetWorkItemType.id,
    },
  )
  await requireActiveCustomFieldPeople(
    directoryId,
    resolved.configuration,
    customFieldValues,
    projectId,
    targetWorkItemType.id,
  )
  const sameWorkflow = !typeChanged || currentWorkflow.id === targetWorkflow.id
  const judgedActorRoles = assertWorkflowRules(resolved.configuration, {
    workItemTypeId: targetWorkItemType.id,
    projectId,
    // Another workflow has no transition from the current status, so its target is entered directly.
    fromStatusId: sameWorkflow ? currentWorkflowStatus.workflowStatusId : undefined,
    toStatusId: nextWorkflowStatus.workflowStatusId,
    actor: resolveWorkflowRuleActor(rulePrincipal, current, projectId),
    state: () => createWorkflowRuleWorkItemState(
      'schedule' in input && input.schedule !== undefined ? input.schedule : current.schedule,
      readCompletionGateAcceptanceCriteria(current, input, options.acceptanceCriteriaMarks, rulePrincipal).length,
      customFieldValues,
    ),
  })
  const relationTransactionItems = typeChanged
    ? await createWorkItemTypeRelationConfigurationTransactionItems(
        directoryId,
        teamId,
        current,
        targetWorkItemType.id,
        resolved.configuration,
        options.relationDependencies,
      )
    : []
  const approvalTransitionConditionChecks = typeChanged
    ? await createWorkItemApprovalTypeChangeConfigurationTransactionItems(
        directoryId,
        teamId,
        current.id,
        targetWorkItemType.id,
        nextWorkflowStatus.workflowStatusId,
        resolved.configuration,
      )
    : []
  const gateFence = await assertWorkItemCompletionGate(
    directoryId,
    teamId,
    current,
    nextWorkflowStatus.statusCategory,
    resolved.configuration,
    () => readCompletionGateAcceptanceCriteria(current, input, options.acceptanceCriteriaMarks, rulePrincipal),
    options.relationDependencies?.fileProofing === undefined
      ? workItemDependencies
      : withCompletionGatePullRequestStores(options.relationDependencies, options.relationDependencies.fileProofing),
    {
      expectedRevision: input.expectedRevision,
      // The override is a person's exception: a service account or another credential never gets one.
      ...(options.completionGateOverrideReason === undefined || rulePrincipal.kind !== 'person'
        ? {}
        : { overrideReason: options.completionGateOverrideReason }),
    },
  )
  const otherConditionChecks = createWorkItemConfigurationGuardConditionChecks(
    getWorkItemConfigurationTableName(),
    directoryId,
    teamId,
    resolved,
  ).concat(
    relationTransactionItems,
    approvalTransitionConditionChecks,
    gateFence.approvalConditionCheck ? [gateFence.approvalConditionCheck] : [],
    gateFence.pullRequestReportCheck ? [gateFence.pullRequestReportCheck] : [],
  )
  const childCompletionConditionChecks = await prepareParentCompletionConditionChecks(
    directoryId,
    teamId,
    current,
    nextWorkflowStatus.statusCategory,
    resolved.configuration,
    options.relationDependencies ?? workItemDependencies,
    // A Type change already fences the graph revision it read before this one.
    relationTransactionItems.length === 0,
    // The pull request report fence is reserved outside the budget, so it never costs the children
    // their revision fences.
    otherConditionChecks.length - (gateFence.pullRequestReportCheck ? 1 : 0),
  )
  return {
    ...inputWithoutTypeChangeResolution,
    // The status was entered by the caller's roles, so the write fails when they change first.
    // An override was allowed by the caller's manager roles, so it is fenced the same way.
    ...withWorkflowRoleConditionChecks(
      inputWithoutTypeChangeResolution,
      rulePrincipal,
      judgedActorRoles || gateFence.override !== undefined,
    ),
    workItemTypeId: targetWorkItemType.id,
    workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
    workflowStatusId: nextWorkflowStatus.workflowStatusId,
    statusCategory: nextWorkflowStatus.statusCategory,
    customFieldValues,
    configurationConditionChecks: otherConditionChecks.concat(childCompletionConditionChecks),
    ...(gateFence.override ? { completionGateOverridden: gateFence.override } : {}),
  }
}

/**
 * Stores a completion Gate reads: approvals, and the Work Item's reported pull requests when a pull
 * request condition is evaluated. A runtime without the pull request stores leaves those conditions
 * `unavailable`, so the Gate fails closed there.
 */
type WorkItemCompletionGateDependencies = Pick<WorkItemDependencies, 'fileProofing'> &
  Partial<Pick<WorkItemDependencies, CompletionGatePullRequestStore>>

/** Stores the completion Gate's pull request conditions read. */
type CompletionGatePullRequestStore = 'agentRuns' | 'agentRunArtifactStatuses' | 'pullRequestStatusReader'

/**
 * Pairs a caller's approval store with the pull request stores the same caller carries, read only
 * when a pull request condition is evaluated. A caller without them, such as an Automation worker,
 * leaves the pull request conditions unavailable.
 *
 * @param source - Caller dependencies that may carry the pull request stores.
 * @param fileProofing - Approval store the caller supplies.
 * @returns Completion Gate dependencies.
 */
function withCompletionGatePullRequestStores(
  source: Partial<Pick<WorkItemDependencies, CompletionGatePullRequestStore>>,
  fileProofing: WorkItemDependencies['fileProofing'],
): WorkItemCompletionGateDependencies {
  return {
    fileProofing,
    get agentRuns() {
      return source.agentRuns
    },
    get agentRunArtifactStatuses() {
      return source.agentRunArtifactStatuses
    },
    get pullRequestStatusReader() {
      return source.pullRequestStatusReader
    },
  }
}

/** Reported pull requests a completion Gate read, with the report generation they were read at. */
type CompletionGatePullRequestRead = {
  /** Verified reported pull requests. */
  pullRequests: WorkItemCompletionGatePullRequests
  /** Condition check that no report named a pull request since they were read (ADR 0146). */
  reportGenerationCheck: WorkItemConfigurationTransactionItems[number]
}

/**
 * Reads the pull requests agents reported on a Work Item, verified through the Workspace's
 * connector (ADR 0103, ADR 0146). When a Work Item is completed, every reported pull request is read
 * from the provider now, and one this read could not verify is not judged on an earlier result. A
 * view reads them as the artifact status view does, so viewing the Gate never bypasses the Work
 * Item's refresh interval. The Work Item's pull request report generation is read first, so a
 * report written after the reports were read fails the check returned with them.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param dependencies - Completion Gate dependencies.
 * @param purpose - `complete` when the Gate decides a completion, `view` when it is only shown.
 * @returns The reported pull requests and their fence, or `undefined` when they could not be read.
 */
async function readCompletionGatePullRequests(
  directoryId: string,
  teamId: string,
  workItemId: string,
  dependencies: WorkItemCompletionGateDependencies,
  purpose: 'complete' | 'view',
): Promise<CompletionGatePullRequestRead | undefined> {
  try {
    // Ambient stores resolve when read, so a runtime that binds none fails here and closes the Gate.
    const { agentRuns, agentRunArtifactStatuses, pullRequestStatusReader } = dependencies
    if (!agentRuns || !agentRunArtifactStatuses || !pullRequestStatusReader) return undefined
    const generation = await agentRuns.getPullRequestReportGeneration(directoryId, teamId, workItemId)
    const target = { directoryId, teamId, workItemId }
    const statusDependencies = { agentRuns, statuses: agentRunArtifactStatuses, reader: pullRequestStatusReader }
    // A completion reads every pull request now, so a connector removed or narrowed after an earlier
    // read cannot complete the Work Item on that read's result.
    const response = purpose === 'complete'
      ? await verifyWorkItemArtifactStatusesNow(target, statusDependencies)
      : await readWorkItemArtifactStatuses(target, statusDependencies)
    return {
      // A view judges stored statuses as the Web checklist does; a status kept through a provider
      // outage is not judged once stale.
      pullRequests: readWorkItemCompletionGatePullRequests(response, new Date()),
      reportGenerationCheck: agentRuns.createPullRequestReportGenerationCheck(directoryId, teamId, workItemId, generation),
    }
  } catch (error) {
    console.error('Reported pull requests could not be read for the completion Gate.', error)
    return undefined
  }
}

/** What a passed completion Gate read and must keep unchanged until the change commits. */
type WorkItemCompletionGateFence = {
  /** Condition check on the approval counts the Gate judged; absent when none was judged. */
  approvalConditionCheck?: WorkItemConfigurationTransactionItems[number]
  /** Approval counts as stored when the Gate judged them; absent when none was judged. */
  observedApprovals?: WorkItemCompletionGateApprovalCounts
  /**
   * Condition check that no report named another pull request since the Gate judged the reported
   * ones; absent when no `required` pull request condition passed.
   */
  pullRequestReportCheck?: WorkItemConfigurationTransactionItems[number]
  /** Override that let the change through although a required condition is unmet. */
  override?: WorkItemCompletionGateOverrideRecord
}

/**
 * Applies the Team's completion Gate to a status change.
 *
 * Only a move into the `completed` category is checked, and nothing is read when the Team sets no
 * Gate. Approval counts that cannot be read leave approval conditions unmet, so the Gate fails closed.
 * When a `required` approval condition passed, the counts it judged are returned so the change can
 * commit only while they are unchanged, also when an override lets other unmet conditions through.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the Work Item.
 * @param current - Work Item before the change.
 * @param nextStatusCategory - Status category after the change.
 * @param configuration - Team Work Item configuration.
 * @param acceptanceCriteria - Criteria after the change, or a function that reads them only when needed.
 * @param dependencies - Approval persistence.
 * @param options - Revision the caller expects to write, and an adjustment of the stored approval
 *   counts for a decision not yet saved.
 * @param options.expectedRevision - Revision the update is conditioned on, when it carries one.
 * @param options.adjustApprovals - Adjusts the stored approval counts for a decision not yet saved.
 * @param options.overrideReason - Reason of a manager override the caller authorized; a blocked
 *   completion then goes through and the override is returned for the record.
 * @returns The approval fence to commit with the change, and the override that let it through.
 * @throws ProjectDataError `409 WorkItemRevisionConflict` when the Gate would judge another revision
 *   than the update writes.
 * @throws WorkItemCompletionGateError `409` when a `required` condition is unmet and no override
 *   was given.
 */
async function assertWorkItemCompletionGate(
  directoryId: string,
  teamId: string,
  current: Pick<TeamIssueResponseItem, 'id' | 'revision' | 'statusCategory'>,
  nextStatusCategory: WorkflowStatusCategory,
  configuration: WorkItemConfiguration,
  acceptanceCriteria: readonly WorkItemAcceptanceCriterion[] | (() => readonly WorkItemAcceptanceCriterion[]),
  dependencies: WorkItemCompletionGateDependencies,
  options: {
    expectedRevision?: unknown
    adjustApprovals?: (summary: ApprovalSummary) => WorkItemCompletionGateApprovalCounts
    overrideReason?: string
  } = {},
): Promise<WorkItemCompletionGateFence> {
  const policy = configuration.completionGate
  if (
    current.statusCategory === 'completed' ||
    nextStatusCategory !== 'completed' ||
    !hasWorkItemCompletionGateConditions(policy)
  ) {
    return {}
  }
  if (typeof options.expectedRevision === 'number' && options.expectedRevision !== current.revision) {
    // The update is fenced by its expected revision, so the Gate must judge that same revision.
    throw new ProjectDataError(409, 'WorkItemRevisionConflict', 'Work Item revision does not match the expected revision.')
  }
  let fence: ApprovalSummaryFence | undefined
  if (needsWorkItemCompletionGateApprovals(policy)) {
    try {
      fence = await dependencies.fileProofing.readApprovalSummaryFence({
        workspaceId: directoryId,
        teamId,
        kind: 'work-item',
        issueId: current.id,
      })
    } catch (error) {
      console.error('Work Item approvals could not be read for the completion Gate.', error)
      fence = undefined
    }
  }
  const pullRequestRead = needsWorkItemCompletionGatePullRequests(policy)
    ? await readCompletionGatePullRequests(directoryId, teamId, current.id, dependencies, 'complete')
    : undefined
  const unmet = evaluateWorkItemCompletionGate(policy, {
    acceptanceCriteria: typeof acceptanceCriteria === 'function' ? acceptanceCriteria() : acceptanceCriteria,
    approvalSummary: fence && options.adjustApprovals ? options.adjustApprovals(fence.summary) : fence?.summary,
    ...(pullRequestRead ? { pullRequests: pullRequestRead.pullRequests } : {}),
  }).filter((condition) => condition.requirement === 'required')
  if (unmet.length > 0 && options.overrideReason === undefined) throw new WorkItemCompletionGateError(unmet)
  const override: WorkItemCompletionGateOverrideRecord | undefined = unmet.length > 0 && options.overrideReason !== undefined
    ? { reason: options.overrideReason, conditions: unmet.map((condition) => condition.condition) }
    : undefined
  // An approval created or decided meanwhile changes the counts, so a required approval condition
  // that passed is fenced, also when an override lets other unmet conditions through. An overridden
  // condition is recorded instead, and a `warn` condition never blocks, so neither needs a fence.
  /**
   * Checks whether a condition is required by the Team's Gate and passed, that is, it is not unmet.
   *
   * @param condition - Completion Gate condition.
   * @returns True only when the condition is `required` and not among the unmet conditions.
   */
  const passedRequired = (condition: WorkItemCompletionGateConditionId): boolean =>
    getWorkItemCompletionGateRequirement(policy, condition) === 'required' &&
    !unmet.some((unmetCondition) => unmetCondition.condition === condition)
  const fencesApprovals = fence !== undefined && (
    passedRequired('no-pending-approvals') || passedRequired('human-approval')
  )
  // A report naming another pull request after the read could hold an open or failing one, so a
  // required pull request condition that passed commits only while no such report was written.
  const fencesPullRequests = pullRequestRead !== undefined && (
    passedRequired('pull-requests-merged') || passedRequired('pull-request-checks') || passedRequired('pull-request-reviews')
  )
  return {
    ...(pullRequestRead && fencesPullRequests ? { pullRequestReportCheck: pullRequestRead.reportGenerationCheck } : {}),
    ...(fence && fencesApprovals
      ? {
          approvalConditionCheck: fence.conditionCheck,
          observedApprovals: {
            pendingCount: fence.summary.pendingCount,
            approvedCount: fence.summary.approvedCount,
            changesRequestedCount: fence.summary.changesRequestedCount,
          },
        }
      : {}),
    ...(override ? { override } : {}),
  }
}

/**
 * Evaluates a Team's completion Gate against a saved Work Item for display, the same way a move into
 * the `completed` category judges it, without changing anything.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the Work Item.
 * @param workItem - Saved Work Item.
 * @param configuration - Team configuration that holds the Gate.
 * @param dependencies - File proofing store for the approval counts.
 * @returns Every condition the Team evaluates with its state, and whether a required one blocks
 * completion. Approval conditions are `unavailable` when the counts cannot be read.
 */
export async function readWorkItemCompletionGateStatus(
  directoryId: string,
  teamId: string,
  workItem: Pick<TeamIssueResponseItem, 'id' | 'acceptanceCriteria'>,
  configuration: Pick<WorkItemConfiguration, 'completionGate'>,
  dependencies: WorkItemCompletionGateDependencies,
): Promise<{ conditions: WorkItemCompletionGateConditionStatus[]; blocksCompletion: boolean }> {
  const policy = configuration.completionGate
  let approvalSummary: WorkItemCompletionGateApprovalCounts | undefined
  if (needsWorkItemCompletionGateApprovals(policy)) {
    try {
      approvalSummary = (await dependencies.fileProofing.readApprovalSummaryFence({
        workspaceId: directoryId,
        teamId,
        kind: 'work-item',
        issueId: workItem.id,
      })).summary
    } catch (error) {
      console.error('Work Item approvals could not be read for the completion Gate status.', error)
    }
  }
  const pullRequestRead = needsWorkItemCompletionGatePullRequests(policy)
    ? await readCompletionGatePullRequests(directoryId, teamId, workItem.id, dependencies, 'view')
    : undefined
  const conditions = describeWorkItemCompletionGate(policy, {
    acceptanceCriteria: workItem.acceptanceCriteria ?? [],
    approvalSummary,
    ...(pullRequestRead ? { pullRequests: pullRequestRead.pullRequests } : {}),
  })
  return {
    conditions,
    blocksCompletion: conditions.some((condition) =>
      condition.requirement === 'required' && condition.state !== 'met'),
  }
}

/**
 * Reads the acceptance criteria a Work Item will hold after an update.
 *
 * @param current - Work Item before the update.
 * @param input - Update body, which may replace the criteria or mark some of them.
 * @param acceptanceCriteriaMarks - Marks a caller sends outside `input`, if any.
 * @param rulePrincipal - Who makes the update; the criteria it marks met record it, as the write does.
 * @returns The criteria after the update.
 */
function readCompletionGateAcceptanceCriteria(
  current: Pick<TeamIssueResponseItem, 'acceptanceCriteria'>,
  input: UpdateTeamIssueRequestBody & { acceptanceCriteriaMarks?: unknown },
  acceptanceCriteriaMarks: unknown,
  rulePrincipal: WorkflowRulePrincipal,
): readonly WorkItemAcceptanceCriterion[] {
  const existing = current.acceptanceCriteria ?? []
  const change = acceptanceCriteriaMarks === undefined
    ? input
    : { acceptanceCriteriaMarks }
  return readAcceptanceCriteriaChange(change, existing, false, acceptanceCriterionMarkerOf(rulePrincipal)) ?? existing
}

/**
 * Applies the Team's parent completion policy to a status change.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the Work Item.
 * @param current - Work Item before the change.
 * @param nextStatusCategory - Status category after the change.
 * @param configuration - Team Work Item configuration.
 * @param dependencies - Relation and Work Item persistence.
 * @param fenceGraph - Whether to fence the graph revision; false when the change already does.
 * @param otherConditionCheckCount - Configuration condition checks the change already sends.
 * @returns Condition checks to commit with the change; none unless a `reject` Team completes it.
 * @throws WorkItemConfigurationError `409 WorkItemOpenChildren` when a child is still open.
 */
async function prepareParentCompletionConditionChecks(
  directoryId: string,
  teamId: string,
  current: TeamIssueResponseItem,
  nextStatusCategory: WorkflowStatusCategory,
  configuration: WorkItemConfiguration,
  dependencies: Pick<WorkItemDependencies, 'teamIssues' | 'workItemConfigurations'>,
  fenceGraph: boolean,
  otherConditionCheckCount: number,
): Promise<WorkItemConfigurationTransactionItems> {
  const policy = configuration.parentCompletionPolicy ?? DEFAULT_WORK_ITEM_PARENT_COMPLETION_POLICY
  if (current.statusCategory === 'completed' || nextStatusCategory !== 'completed' || policy !== 'reject') {
    return []
  }
  return assertWorkItemChildrenClosed(
    directoryId,
    teamId,
    current.id,
    dependencies,
    fenceGraph,
    otherConditionCheckCount,
  )
}

/** Child Work Items read at once while checking that a parent can be completed. */
const CHILD_COMPLETION_READ_CONCURRENCY = 16

/**
 * Most configuration condition checks one Work Item update sends.
 *
 * DynamoDB allows 100 items per transaction. The rest are left for the update itself, its event,
 * audit, authorization, and other fences the persistence adapter adds, and for the completion
 * Gate's pull request report fence, which is not counted against this budget (ADR 0146).
 */
const WORK_ITEM_UPDATE_CONFIGURATION_CHECK_BUDGET = 70

/**
 * Rejects completing a parent while one of its non-archived children is still open, and fences
 * what it read into the parent's update transaction.
 *
 * The relation graph revision fences a child attached meanwhile, and each child's revision fences
 * a child reopened meanwhile. When the children's checks would push the update past
 * {@link WORK_ITEM_UPDATE_CONFIGURATION_CHECK_BUDGET} together with its other checks, only the
 * graph is fenced, so a child reopened while the parent's update commits is not detected.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the parent.
 * @param parentWorkItemId - Parent about to be completed.
 * @param dependencies - Relation and Work Item persistence.
 * @param fenceGraph - Whether to fence the graph revision; false when the update already does.
 * @param otherConditionCheckCount - Configuration condition checks the update already sends.
 * @returns Condition checks to commit with the parent's update.
 * @throws WorkItemConfigurationError `409 WorkItemOpenChildren` when a child is neither completed nor canceled.
 */
async function assertWorkItemChildrenClosed(
  directoryId: string,
  teamId: string,
  parentWorkItemId: string,
  dependencies: Pick<WorkItemDependencies, 'teamIssues' | 'workItemConfigurations'>,
  fenceGraph: boolean,
  otherConditionCheckCount: number,
): Promise<WorkItemConfigurationTransactionItems> {
  const children = await dependencies.workItemConfigurations.listRelations(
    directoryId,
    teamId,
    parentWorkItemId,
    { types: ['child'] },
  )
  const childIds = children.relations.map((relation) => relation.targetWorkItemId)
  const childRevisions: { workItemId: string, revision: number }[] = []
  let openChildCount = 0
  for (let index = 0; index < childIds.length; index += CHILD_COMPLETION_READ_CONCURRENCY) {
    const details = await Promise.all(childIds
      .slice(index, index + CHILD_COMPLETION_READ_CONCURRENCY)
      .map(async (childId) => {
        try {
          return await dependencies.teamIssues.getTeamIssueDetail(
            directoryId,
            teamId,
            childId,
            { consistentIssueRead: true, includeEvents: false },
          )
        } catch (error) {
          // A deleted child can leave its relation behind. It can never be reopened, so it is
          // not open, and the graph revision fence still catches a child added meanwhile.
          if (isTeamIssueNotFoundError(error)) return undefined
          throw error
        }
      }))
    for (const detail of details) {
      if (!detail) continue
      const { issue } = detail
      childRevisions.push({ workItemId: issue.id, revision: issue.revision })
      if (issue.archivedAt === undefined && !isWorkItemHierarchyClosedCategory(issue.statusCategory)) {
        openChildCount += 1
      }
    }
  }
  if (openChildCount > 0) {
    throw new WorkItemConfigurationError(
      409,
      'WorkItemOpenChildren',
      // The count can include children the caller cannot read, so the message leaves it out.
      'A child Work Item is still open. Complete or cancel the children before completing the parent.',
    )
  }
  const graphConditionChecks = fenceGraph
    ? [createWorkItemRelationGraphRevisionConditionCheck(
        getWorkItemConfigurationTableName(),
        directoryId,
        teamId,
        children.graphRevision,
      )]
    : []
  const childFencesFit = otherConditionCheckCount + graphConditionChecks.length + childRevisions.length <=
    WORK_ITEM_UPDATE_CONFIGURATION_CHECK_BUDGET
  return [
    ...graphConditionChecks,
    ...(childFencesFit
      ? childRevisions.map((child) => createWorkItemRevisionConditionCheck(
          getTeamIssuesTableName(),
          directoryId,
          teamId,
          child.workItemId,
          child.revision,
        ))
      : []),
  ]
}

/**
 * Reads pending Work Item approval transitions needed by a type-change check.
 *
 * @param directoryId - Workspace whose Work Item is being changed.
 * @param teamId - Team that owns the Work Item.
 * @param issueId - Work Item whose approvals are inspected.
 * @returns Pending approval transitions and their commit-time row fences.
 * @throws WorkItemConfigurationError when approval storage cannot be inspected.
 */
async function readPendingWorkItemApprovalCompletionTransitions(
  directoryId: string,
  teamId: string,
  issueId: string,
): Promise<PendingWorkItemApprovalCompletionTransition[]> {
  try {
    return await workItemDependencies.fileProofing.listPendingWorkItemApprovalCompletionTransitions({
      workspaceId: directoryId,
      teamId,
      kind: 'work-item',
      issueId,
    })
  } catch {
    throw new WorkItemConfigurationError(
      503,
      'WorkItemConfigurationDependencyUnavailable',
      'Pending Work Item approval transitions could not be inspected.',
    )
  }
}

/**
 * Validates one pending approval transition against the post-change Work Item state.
 *
 * @param configuration - Candidate Work Item configuration.
 * @param reference - Pending approval transition read from durable storage.
 * @param targetWorkItemTypeId - Work Item Type after the change.
 * @param targetWorkflowStatusId - Workflow status after the change.
 * @returns Nothing when the completion transition remains usable.
 * @throws WorkItemConfigurationError when the transition is no longer allowed.
 */
function assertWorkItemApprovalCompletionTransitionCompatible(
  configuration: WorkItemConfiguration,
  reference: PendingWorkItemApprovalCompletionTransition,
  targetWorkItemTypeId: string,
  targetWorkflowStatusId: string,
): void {
  const completionStatus = resolveWorkflowStatus(
    configuration,
    reference.completionTransition,
    targetWorkItemTypeId,
  )
  assertWorkflowTransitionAllowed(
    configuration,
    targetWorkflowStatusId,
    completionStatus.workflowStatusId,
    targetWorkItemTypeId,
  )
}

/**
 * Validates pending approval transitions and returns their commit-time row fences.
 *
 * @param directoryId - Workspace whose Work Item is being changed.
 * @param teamId - Team that owns the Work Item.
 * @param issueId - Work Item whose approvals are inspected.
 * @param targetWorkItemTypeId - Work Item Type after the change.
 * @param targetWorkflowStatusId - Workflow status after the change.
 * @param configuration - Candidate Work Item configuration.
 * @returns Approval row condition checks for the Work Item transaction.
 * @throws WorkItemConfigurationError when a pending approval would be broken.
 */
async function createWorkItemApprovalTypeChangeConfigurationTransactionItems(
  directoryId: string,
  teamId: string,
  issueId: string,
  targetWorkItemTypeId: string,
  targetWorkflowStatusId: string,
  configuration: WorkItemConfiguration,
): Promise<WorkItemConfigurationTransactionItems> {
  const references = await readPendingWorkItemApprovalCompletionTransitions(
    directoryId,
    teamId,
    issueId,
  )
  for (const reference of references) {
    try {
      assertWorkItemApprovalCompletionTransitionCompatible(
        configuration,
        reference,
        targetWorkItemTypeId,
        targetWorkflowStatusId,
      )
    } catch (error) {
      if (error instanceof WorkItemConfigurationError) {
        throw new WorkItemConfigurationError(
          409,
          'WorkItemApprovalCompletionTransitionConflict',
          `Pending approval "${reference.approvalId}" cannot complete after this Work Item Type change.`,
        )
      }
      throw error
    }
  }
  return references.map((reference) => reference.conditionCheck)
}

/**
 * Checks whether a previewed type/status pair would break a pending approval transition.
 *
 * @param directoryId - Workspace whose Work Item is being previewed.
 * @param teamId - Team that owns the Work Item.
 * @param issueId - Work Item whose approvals are inspected.
 * @param targetWorkItemTypeId - Previewed Work Item Type.
 * @param targetWorkflowStatusId - Previewed workflow status.
 * @param configuration - Current Work Item configuration.
 * @returns Whether any pending approval cannot complete after the preview.
 */
export async function hasWorkItemApprovalCompletionTransitionConflict(
  directoryId: string,
  teamId: string,
  issueId: string,
  targetWorkItemTypeId: string,
  targetWorkflowStatusId: string,
  configuration: WorkItemConfiguration,
): Promise<boolean> {
  const references = await readPendingWorkItemApprovalCompletionTransitions(
    directoryId,
    teamId,
    issueId,
  )
  return references.some((reference) => {
    try {
      assertWorkItemApprovalCompletionTransitionCompatible(
        configuration,
        reference,
        targetWorkItemTypeId,
        targetWorkflowStatusId,
      )
      return false
    } catch (error) {
      if (error instanceof WorkItemConfigurationError) return true
      throw error
    }
  })
}
