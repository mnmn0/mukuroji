import { createHash } from 'node:crypto'
import {
  parseUpdateProjectAgentPolicyRequest,
  type ProjectAgentPolicy,
  type ProjectAgentPolicyResponse,
} from '@mukuroji/contracts'
import {
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
  type MutationAuditContext,
} from '../../modules/audit/audit'
import { AgentRunError, type AgentRunTransactItem } from '../../modules/agent-runs'
import { ProjectDataError } from '../../modules/directory'
import { workItemDependencies } from '../shared/app-dependencies'
import { createPlanningCallerAuthorizationConditionChecks } from '../shared/planning-access'
import {
  canWorkspaceBusinessWrite,
  hasEnterprisePermissionAtResource,
  requireTeamPermission,
  requireWorkspaceBusinessRead,
  requireWorkspaceBusinessWrite,
  type WorkspacePrincipal,
} from '../shared/project-access'
import {
  requireTeamProjectAccess,
  requireTeamProjectManager,
} from '../shared/project-manager-access'
import type { TeamPermissionContext } from '../shared/workspace-access'

/**
 * Builds the refusal a caller who may see the Project but not manage it receives.
 *
 * @returns Forbidden error with a stable code.
 */
function createProjectAgentPolicyForbiddenError(): ProjectDataError {
  return new ProjectDataError(
    403,
    'ProjectAgentPolicyForbidden',
    'Only a Project manager can change which agent runtimes the Project allows.',
  )
}

/**
 * Reports whether the caller may save the policy, without refusing the read.
 *
 * A direct Team grant reports every Project role as viewer at viewer level, so the roles are read
 * again at manager level before the answer is `false`. An Enterprise grant is evaluated again for
 * `projects.manage` at the Project, the permission a save is authorized with.
 *
 * @param principal - Authenticated principal.
 * @param context - Team permission context read at viewer level.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns Whether a save by this caller would be authorized.
 */
async function canEditProjectAgentPolicy(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  teamId: string,
  projectId: string,
): Promise<boolean> {
  if (!canWorkspaceBusinessWrite(principal)) return false
  // The read was authorized for `projects.read`, so its Enterprise Project roles stop at viewer.
  // A save is authorized for `projects.manage` at the same Project, which gives a manager role, so
  // that permission is evaluated again at the Project resource here.
  const resource = principal.enterpriseAuthorizationResource
  if (
    !principal.isSystemAdmin &&
    principal.enterpriseAuthorizationEvaluation !== undefined &&
    resource?.kind === 'project' &&
    resource.targetId === projectId &&
    resource.parentTeamId === teamId
  ) {
    return hasEnterprisePermissionAtResource(principal, 'projects.manage', resource)
  }
  try {
    await requireTeamProjectManager(principal, context, teamId, projectId, createProjectAgentPolicyForbiddenError)
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 403) return false
    throw error
  }
  return true
}

/**
 * Adds the action the viewer may take to a policy.
 *
 * @param policy - Policy as read or saved.
 * @param canEdit - Whether the viewer may save it.
 * @returns The response body.
 */
function toProjectAgentPolicyResponse(policy: ProjectAgentPolicy, canEdit: boolean): ProjectAgentPolicyResponse {
  return { ...policy, canEdit }
}

/**
 * Reads one Project's agent runtime policy for a caller who can see the Project.
 *
 * A Project outside the Team and a Project the caller may not see both answer 404, so the response
 * does not reveal which Projects exist.
 *
 * @param principal - Viewer.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns The saved policy, or the default that allows every runtime, with `canEdit`.
 */
export async function getWebProjectAgentPolicy(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
): Promise<ProjectAgentPolicyResponse> {
  requireWorkspaceBusinessRead(principal)
  const context = await requireTeamPermission(principal, teamId, 'viewer')
  requireTeamProjectAccess(principal, context, teamId, projectId)
  const [policy, canEdit] = await Promise.all([
    workItemDependencies.agentRuns.getProjectAgentPolicy(principal.directoryId, teamId, projectId),
    // Resolved the way a save resolves it, so the panel is read-only exactly when a save would fail.
    canEditProjectAgentPolicy(principal, context, teamId, projectId),
  ])
  return toProjectAgentPolicyResponse(policy, canEdit)
}

/**
 * Saves one Project's agent runtime policy for a Project manager, with revision CAS, a replay
 * receipt, and an audit event. The body is validated only after the caller is authorized.
 *
 * @param principal - Project manager, Team manager, or Workspace administrator.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param body - Untrusted request body.
 * @param auditContext - Audit context of the request.
 * @returns The saved policy with `canEdit`.
 */
export async function updateWebProjectAgentPolicy(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
  body: unknown,
  auditContext: MutationAuditContext,
): Promise<ProjectAgentPolicyResponse> {
  requireWorkspaceBusinessWrite(principal)
  const context = await requireTeamPermission(principal, teamId, 'viewer')
  await requireTeamProjectManager(principal, context, teamId, projectId, createProjectAgentPolicyForbiddenError)
  let update
  try {
    update = parseUpdateProjectAgentPolicyRequest(body)
  } catch (error) {
    throw new AgentRunError('validation_failed', error instanceof TypeError ? error.message : 'The Project agent policy body is invalid.', {
      pointer: '/allowedRuntimes',
    })
  }
  const store = workItemDependencies.agentRuns
  const before = await store.getProjectAgentPolicy(principal.directoryId, teamId, projectId)
  const now = new Date()
  const auditPut = createMutationAuditEventPut(getConfiguredAuditTableName(), auditContext, {
    directoryId: principal.directoryId,
    eventType: 'project-agent-policy.updated',
    entityType: 'project-agent-policy',
    entityId: `team/${teamId}/project/${projectId}/agent-policy`,
    action: 'updated',
    occurredAt: now.toISOString(),
    summary: 'The agent runtimes the Project allows were updated.',
    changes: [
      {
        field: 'allowedRuntimes',
        before: before.allowedRuntimes.join(','),
        after: update.allowedRuntimes.join(','),
      },
    ].filter((change) => change.before !== change.after),
    metadata: { adapter: 'project-agent-policy', teamId, projectId, beforeRevision: update.expectedRevision },
  })
  // The caller's membership and Enterprise control must still hold when the policy commits.
  const callerAuthorization: AgentRunTransactItem[] = createPlanningCallerAuthorizationConditionChecks(
    principal,
    [],
    principal.principalKind !== 'service-account',
  )
  // A retry with the same Idempotency-Key replays the committed save instead of failing its revision check.
  const mutationKey = createHash('sha256')
    .update(`project-agent-policy\0${projectId}\0${principal.userKey}\0${auditContext.idempotencyKeyHash}`)
    .digest('hex')
  const saved = await store.saveProjectAgentPolicy(
    principal.directoryId,
    teamId,
    projectId,
    update,
    principal.userKey,
    now,
    mutationKey,
    [...callerAuthorization, ...(auditPut ? [auditPut] : [])],
  )
  return toProjectAgentPolicyResponse(saved, true)
}
