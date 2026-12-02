import type { EnterprisePermissionId } from '@mukuroji/contracts'
import { PublicApiServiceError } from '../../modules/developer-platform/public-api'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { resolveWorkspaceMemberPrincipal } from './developer-platform-access'
import type { WorkspacePrincipal } from './project-access'
import { evaluateEnterpriseRequestAccess } from './request-authorization'

/** Permission that lets a caller read each kind of question source, then its alternatives. */
const SOURCE_PERMISSIONS = {
  workItems: ['work-items.read'],
  documents: ['documents.read', 'documents.write', 'documents.manage'],
  time: ['teams.read'],
} as const

/**
 * The caller's principal for each kind of question source. Each kind is authorized with its own
 * permission, so a role that grants only Documents never reads a Work Item and the reverse
 * (ADR 0124). A kind the caller cannot read is left out.
 */
export type WorkspaceAskAccess = {
  /** Principal authorized for Work Items, their comments, and the Slack channels mapped to them. */
  workItems?: WorkspacePrincipal
  /** Principal authorized for Documents. */
  documents?: WorkspacePrincipal
  /**
   * Principal authorized for the Teams' time records, which a Work Item timeline totals
   * (ADR 0128). Reading a Work Item alone does not allow reading the time recorded on it.
   */
  time?: WorkspacePrincipal
}

/**
 * Reports whether an error only means the caller lacks one permission, so the question goes on
 * with the other kinds of sources.
 *
 * @param error - Error from resolving a principal.
 * @returns Whether the permission is denied.
 */
function isPermissionDenied(error: unknown): boolean {
  return (error instanceof WorkspaceAccessError || error instanceof PublicApiServiceError) && error.status === 403
}

/**
 * Resolves the member's principal for each kind of source with that kind's own permission,
 * evaluating Team and Project scoped Enterprise grants.
 *
 * @param workspaceId - Workspace ID.
 * @param memberUserId - Member's user key.
 * @returns Principal per kind; fails with the first denial when the member can read neither Work
 *   Items nor Documents.
 */
export async function resolveWorkspaceAskAccess(workspaceId: string, memberUserId: string): Promise<WorkspaceAskAccess> {
  /**
   * Resolves the member's principal for one source kind, keeping a denial as a value.
   *
   * @param permission - Permission the kind needs.
   * @returns The principal, or the error that denied it.
   */
  const resolve = async (permission: 'work-items.read' | 'documents.read' | 'teams.read') => {
    try {
      return {
        principal: await resolveWorkspaceMemberPrincipal(workspaceId, memberUserId, {
          permission,
          ...(permission === 'documents.read' ? { alternativePermissions: ['documents.write', 'documents.manage'] } : {}),
          evaluateProjectScopes: true,
        }),
      }
    } catch (error) {
      if (isPermissionDenied(error)) return { error }
      throw error
    }
  }
  const [workItems, documents, time] = await Promise.all([
    resolve('work-items.read'),
    resolve('documents.read'),
    resolve('teams.read'),
  ])
  if (!workItems.principal && !documents.principal) throw workItems.error
  return {
    ...(workItems.principal ? { workItems: workItems.principal } : {}),
    ...(documents.principal ? { documents: documents.principal } : {}),
    ...(time.principal ? { time: time.principal } : {}),
  }
}

/**
 * Resolves a signed-in member's access per kind of source. A member without Enterprise roles
 * reads with their Workspace and Project roles, the same for every kind; a member with Enterprise
 * roles has each kind evaluated with its own permission and scoped grants.
 *
 * @param principal - Authenticated member.
 * @returns Principal per kind.
 */
export async function resolveSignedInWorkspaceAskAccess(principal: WorkspacePrincipal): Promise<WorkspaceAskAccess> {
  if (principal.isSystemAdmin ||
    principal.enterpriseAuthorizationEvaluation === undefined ||
    principal.principalKind === 'break-glass') {
    return { workItems: principal, documents: principal, time: principal }
  }
  if (principal.principalKind === 'service-account') {
    const [workItems, documents, time] = await Promise.all([
      rescopeServiceAccountPrincipal(principal, SOURCE_PERMISSIONS.workItems),
      rescopeServiceAccountPrincipal(principal, SOURCE_PERMISSIONS.documents),
      rescopeServiceAccountPrincipal(principal, SOURCE_PERMISSIONS.time),
    ])
    if (!workItems && !documents) {
      throw new WorkspaceAccessError(403, 'WorkspacePermissionDenied', 'Service account cannot read Work Items or Documents.')
    }
    return {
      ...(workItems ? { workItems } : {}),
      ...(documents ? { documents } : {}),
      ...(time ? { time } : {}),
    }
  }
  return await resolveWorkspaceAskAccess(principal.directoryId, principal.userKey)
}

/**
 * Evaluates a service account's own roles for one kind of source, the way its request was
 * evaluated for the route, so a role without that kind's permission reads none of it.
 *
 * @param principal - Authenticated service account with its Enterprise evaluation.
 * @param permissions - The kind's permission followed by its alternatives.
 * @returns The account's principal scoped to that permission, or undefined when it has none.
 */
async function rescopeServiceAccountPrincipal(
  principal: WorkspacePrincipal,
  permissions: readonly EnterprisePermissionId[],
): Promise<WorkspacePrincipal | undefined> {
  const evaluation = principal.enterpriseAuthorizationEvaluation
  if (evaluation === undefined) return undefined
  const access = await evaluateEnterpriseRequestAccess({
    workspaceId: principal.directoryId,
    resource: { workspaceId: principal.directoryId, kind: 'workspace' },
    evaluateProjectScopes: true,
    requiredPermissions: permissions,
    ...evaluation,
  })
  if (!access.allowed) return undefined
  return {
    ...principal,
    enterprisePermissions: access.permissions,
    enterpriseAuthorizationResource: access.resource,
    enterpriseGrantedRoutePermission: access.grantedRoutePermission,
    enterpriseGrantedRoutePermissions: access.grantedRoutePermissions,
    enterpriseRouteAuthorizedAtResource: access.authorizedAtResource,
    enterpriseProjectAccesses: access.projectAccesses,
    enterpriseProjectScopeAccesses: access.projectScopeAccesses,
    enterpriseAuthorizedTeamIds: access.authorizedTeamIds,
    enterpriseTeamAccesses: access.teamAccesses,
  }
}
