import { PublicApiServiceError } from '../../modules/developer-platform/public-api'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { resolveWorkspaceMemberPrincipal } from './developer-platform-access'
import type { WorkspacePrincipal } from './project-access'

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
 * @returns Principal per kind; fails with the first denial when the member can read neither.
 */
export async function resolveWorkspaceAskAccess(workspaceId: string, memberUserId: string): Promise<WorkspaceAskAccess> {
  const resolve = async (permission: 'work-items.read' | 'documents.read') => {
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
  const [workItems, documents] = await Promise.all([resolve('work-items.read'), resolve('documents.read')])
  if (!workItems.principal && !documents.principal) throw workItems.error
  return {
    ...(workItems.principal ? { workItems: workItems.principal } : {}),
    ...(documents.principal ? { documents: documents.principal } : {}),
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
    principal.principalKind === 'service-account' ||
    principal.principalKind === 'break-glass') {
    return { workItems: principal, documents: principal }
  }
  return await resolveWorkspaceAskAccess(principal.directoryId, principal.userKey)
}
