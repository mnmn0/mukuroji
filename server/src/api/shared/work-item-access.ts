import {
  ProjectDataError,
  type ProjectDirectoryTeamResponse,
  type ProjectRole,
} from '../../modules/directory'
import {
  readAssignedProjectId,
  type CreateTeamIssueRequestBody,
  type TeamIssueDetailReadOptions,
  type TeamIssueResponseItem,
  type UpdateTeamIssueRequestBody,
  type WorkItemIdempotencyTransaction,
  type WorkItemAuthorizationSnapshot,
} from '../../modules/work-items'
import type { IdempotencyMutationToken } from '../../modules/developer-platform/application/ports'
import {
  developerPlatformDependencies,
  workItemDependencies,
  workspaceDependencies,
  type AutomationActionExecutorDependencies,
} from './app-dependencies'
import {
  canAccessAssignedProject,
  canWorkspaceBusinessWrite,
  hasEnterprisePermissionAtResource,
  type ProjectPrincipal,
  requireAssignedProjectPermission,
  requireTeamPermission,
  type WorkspacePrincipal,
} from './project-access'
import { projectLifecycleAcceptsNewWorkItems } from '@mukuroji/contracts'
import { getEnv } from './runtime-config'
import { isRecord } from './value-guards'
import {
  findTeamProjectAccess,
  projectAccessAllows,
  projectAccessAppliesToTeam,
  type TeamPermissionContext,
  type TeamPermissionReadContext,
} from './workspace-access'

/**
 * Workspace 横断 Work Item API が返す response body です。
 */
export type WorkItemsResponse = {
  /**
   * 現在ユーザーが参照できる canonical Work Item 一覧です。
   */
  workItems: TeamIssueResponseItem[]
}

/**
 * Loads a Team Work Item after verifying that the principal holds the required role.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team that owns the resource.
 * @param issueId - Work Item ID within the Team.
 * @param minimumRole - Minimum role the principal must hold.
 * @param detailReadOptions - Work Item detail read options.
 * @returns The authorized Work Item together with its permission context.
 */
export async function loadAuthorizedTeamIssue(
  principal: WorkspacePrincipal,
  teamId: string,
  issueId: string,
  minimumRole: ProjectRole,
  detailReadOptions: TeamIssueDetailReadOptions = {
    consistentIssueRead: true,
    includeEvents: false,
  },
  readContext?: TeamPermissionReadContext,
) {
  const context = await requireTeamPermission(principal, teamId, minimumRole, readContext)
  const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
    principal.directoryId,
    teamId,
    issueId,
    detailReadOptions,
  )
  requireAssignedProjectPermission(
    principal,
    context,
    detail.issue.assignedProjectId,
    minimumRole,
  )

  return { context, detail }
}

/**
 * Checks whether the principal can write the Work Item.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context of the principal.
 * @param assignedProjectId - Project the Work Item is assigned to.
 * @returns `true` when the principal may write the Work Item.
 */
export function canWriteTeamIssue(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  assignedProjectId: string | undefined,
) {
  if (principal.workspaceRole === 'guest') {
    return false
  }

  if (principal.isSystemAdmin) {
    return true
  }

  if (assignedProjectId) {
    const access = findTeamProjectAccess(context, assignedProjectId)
    return access !== undefined && projectAccessAllows(access, 'member')
  }

  return context.projectAccesses?.some((access) =>
    projectAccessAppliesToTeam(access, context.team.id) && projectAccessAllows(access, 'member')
  ) ?? false
}

/**
 * Filters Work Items down to those the principal can access.
 *
 * @param issues - Work Items to filter.
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context of the principal.
 * @returns The accessible Work Items.
 */
export function filterAccessibleTeamIssues(
  issues: TeamIssueResponseItem[],
  principal: ProjectPrincipal,
  context: TeamPermissionContext,
) {
  return issues.filter((issue) =>
    canAccessAssignedProject(principal, context, issue.assignedProjectId, 'viewer'),
  )
}

/** Returns the configured canonical Work Item table used by transaction fences. */
export function getTeamIssuesTableName(): string {
  return getEnv('WORK_ITEMS_TABLE_NAME') ??
    'mukuroji-team-issues-local'
}

/**
 * Creates the read limit that detects lists exceeding the response limit.
 *
 * @param limit - Maximum number of items.
 * @returns The limit plus one, or `undefined` when unlimited.
 */
export function createWorkItemListProbeLimit(limit: number | undefined) {
  return limit === undefined ? undefined : limit + 1
}

/**
 * Asserts that a Work Item list does not exceed its limit.
 *
 * @param items - Items to check.
 * @param limit - Maximum number of items.
 * @param scope - Scope named in the error message.
 */
export function assertWorkItemListWithinLimit(
  items: readonly unknown[],
  limit: number | undefined,
  scope: string,
) {
  if (limit !== undefined && items.length > limit) {
    throw createWorkItemListLimitExceededError(
      `${scope} has more than ${limit} Work Items.`,
    )
  }
}

/**
 * Creates the error returned when an aggregate Work Item list exceeds its limit.
 *
 * @param reason - Reason included in the error message.
 * @returns The 413 project data error.
 */
export function createWorkItemListLimitExceededError(reason: string) {
  return new ProjectDataError(
    413,
    'WorkItemListLimitExceeded',
    `${reason} Refine the Workspace before loading the aggregate Work Item list.`,
  )
}

/**
 * Normalizes the assigned Project of a Work Item create or update body against the Team.
 *
 * @param input - Request input.
 * @param team - Team directory entry.
 * @returns The normalized input.
 */
export function normalizeTeamIssueInput<TInput extends CreateTeamIssueRequestBody | UpdateTeamIssueRequestBody>(
  input: TInput,
  team: ProjectDirectoryTeamResponse,
) {
  if (!('assignedProjectId' in input)) {
    return input
  }

  const assignedProjectId = readAssignedProjectId(input.assignedProjectId)

  if (
    assignedProjectId &&
    !team.projects.some((project) => project.id === assignedProjectId)
  ) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      `Assigned project "${assignedProjectId}" is not active in team "${team.id}".`,
    )
  }

  return {
    ...input,
    assignedProjectId,
  }
}

/**
 * Rejects creating a Work Item in a Project whose lifecycle no longer accepts new work.
 *
 * Existing Work Items of a `closed` Project stay readable and editable; only creation is
 * rejected. When the directory can build a commit-time fence, the creating transaction makes the
 * decision: it first recognizes a retry of a create that already succeeded and returns that Work
 * Item, so closing the Project after the first attempt does not turn an idempotent retry into a
 * failure. Without a fence, the directory snapshot decides.
 *
 * @param directoryId - Owning Workspace directory identifier.
 * @param team - Active Team row whose Projects carry their lifecycle state.
 * @param assignedProjectId - Normalized Project the new Work Item is assigned to.
 * @param projectDirectory - Directory port that builds the commit-time fence.
 * @returns Create input fields carrying the commit-time Project fence.
 */
export async function requireAssignedProjectAcceptsNewWorkItems(
  directoryId: string,
  team: ProjectDirectoryTeamResponse,
  assignedProjectId: string | null | undefined,
  projectDirectory: AutomationActionExecutorDependencies['projectDirectory'] =
    workspaceDependencies.projectDirectory,
): Promise<Pick<CreateTeamIssueRequestBody, 'newWorkItemProjectConditionCheck'>> {
  if (!assignedProjectId) return {}
  const createConditionCheck = projectDirectory.createNewWorkItemProjectConditionCheck
  if (createConditionCheck) {
    return {
      newWorkItemProjectConditionCheck: await createConditionCheck.call(
        projectDirectory,
        directoryId,
        team.id,
        assignedProjectId,
      ),
    }
  }
  const project = team.projects.find((candidate) => candidate.id === assignedProjectId)
  if (project && !projectLifecycleAcceptsNewWorkItems(project.lifecycleState)) {
    throw new ProjectDataError(
      409,
      'ProjectClosedForNewWorkItems',
      `Project "${assignedProjectId}" is ${project.lifecycleState} and does not accept new Work Items.`,
    )
  }
  return {}
}

/**
 * Rejects named internal fields before normalization can spread an untrusted object.
 *
 * @param input - Untrusted Work Item body already narrowed to a record.
 * @param fields - Adapter-owned field names forbidden at the boundary.
 */
export function rejectWorkItemInternalFields(
  input: unknown,
  fields: readonly string[],
): void {
  if (!isRecord(input)) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Work Item body must be an object.',
    )
  }
  const suppliedFields = fields.filter((field) => field in input)
  if (suppliedFields.length > 0) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      `Work Item body contains internal fields: ${suppliedFields.join(', ')}.`,
    )
  }
}

/**
 * Captures application-level authorization generations for a Work Item mutation.
 *
 * @param principal - Principal authorized against current Workspace state.
 * @param planningRevision - Planning authorization revision observed with the principal.
 * @returns A storage-agnostic authorization snapshot for the Work Item port.
 */
export function createWorkItemAuthorizationSnapshot(
  principal: WorkspacePrincipal,
  planningRevision: number,
): WorkItemAuthorizationSnapshot {
  return {
    workspaceId: principal.directoryId,
    memberKey: principal.userKey,
    workspaceMemberVersion: principal.workspaceMember.version,
    planningRevision,
    ...(principal.enterpriseIdentityControlRevision === undefined
      ? {}
      : {
          enterpriseControlRevision:
            principal.enterpriseIdentityControlRevision,
        }),
    ...(principal.enterpriseOrgStructureRevision === undefined
      ? {}
      : { orgStructureRevision: principal.enterpriseOrgStructureRevision }),
  }
}

/**
 * Creates the idempotency transaction for a Work Item mutation.
 *
 * @param workspaceId - Workspace that scopes the operation.
 * @param token - Idempotency mutation token, when the request carries one.
 * @returns The idempotency transaction, or `undefined` when none applies.
 */
export function createWorkItemIdempotencyTransaction(
  workspaceId: string,
  token: IdempotencyMutationToken | undefined,
): WorkItemIdempotencyTransaction | undefined {
  if (!token || !developerPlatformDependencies.transactions.prepareIdempotencyCompletionTransactWrite) {
    return undefined
  }
  return {
    async prepare(response) {
      return developerPlatformDependencies.transactions.prepareIdempotencyCompletionTransactWrite?.({
        workspaceId,
        credentialId: token.credentialId,
        idempotencyKey: token.idempotencyKey,
        requestFingerprint: token.requestFingerprint,
        reservationId: token.reservationId,
        response,
      })
    },
  }
}

/** Answers whether the caller may change a listed Work Item of a Team context and Project. */
export type ListedWorkItemEditCheck = (context: TeamPermissionContext, assignedProjectId: string | undefined) => boolean

/**
 * Builds the check that tells whether the caller may change a Work Item that a Workspace list
 * returned, with the rules its update, schedule, and bulk endpoints apply: a non-guest who can
 * write, holding the member role on the Work Item's Project, or on the Team when it has none.
 * The list shows the other lines read-only; every change is still authorized by its endpoint.
 *
 * An Enterprise principal's list context carries the roles of the read grant, viewer even for a
 * Project writer, so its right comes from `work-items.write`, the permission those endpoints
 * need, evaluated at the Project. A Work Item without one needs both `teams.write` and
 * `work-items.write` at the Team, or `work-items.write` at one of its Projects, as the Team member
 * role check and the route permission of the endpoints do.
 * Answers are kept per Team and Project, as a page repeats them.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns The check for the Work Items of one list response.
 */
export function createListedWorkItemEditCheck(principal: WorkspacePrincipal): ListedWorkItemEditCheck {
  // A read route's Enterprise permissions hold only the read grant, so an Enterprise principal is
  // gated on the guest role alone and its write grants are evaluated below.
  const canWrite = principal.enterpriseAuthorizationEvaluation === undefined
    ? canWorkspaceBusinessWrite(principal)
    : principal.workspaceRole !== 'guest'
  const answers = new Map<string, boolean>()
  /** Evaluates `work-items.write` at one Project of a Team. */
  const enterpriseWrites = (teamId: string, projectId: string) =>
    hasEnterprisePermissionAtResource(principal, 'work-items.write',
      { workspaceId: principal.directoryId, kind: 'project', targetId: projectId, parentTeamId: teamId })
  /** Evaluates `work-items.write` granted at the Team itself, as the Team's Work Item routes require. */
  const enterpriseTeamWorkItemWrites = (teamId: string) =>
    hasEnterprisePermissionAtResource(principal, 'work-items.write',
      { workspaceId: principal.directoryId, kind: 'team', targetId: teamId })
  /** Evaluates `teams.write` granted at the Team itself, as the Team member role check of the endpoints does. */
  const enterpriseTeamWrites = (teamId: string) =>
    hasEnterprisePermissionAtResource(principal, 'teams.write',
      { workspaceId: principal.directoryId, kind: 'team', targetId: teamId })
  return (context, assignedProjectId) => {
    if (!canWrite) return false
    if (principal.isSystemAdmin) return true
    const key = JSON.stringify([context.team.id, assignedProjectId ?? null])
    const known = answers.get(key)
    if (known !== undefined) return known
    const answer = principal.enterpriseAuthorizationEvaluation === undefined
      ? canWriteTeamIssue(principal, context, assignedProjectId)
      : assignedProjectId
        ? enterpriseWrites(context.team.id, assignedProjectId)
        // A Work Item without a Project needs the Team member role, `teams.write` at the Team or a
        // writer of any of its Projects, and the `work-items.write` that the Team's Work Item
        // routes require. Neither Team grant is enough alone.
        : enterpriseTeamWrites(context.team.id) && enterpriseTeamWorkItemWrites(context.team.id) ||
          context.team.projects.some((project) => enterpriseWrites(context.team.id, project.id))
    answers.set(key, answer)
    return answer
  }
}
