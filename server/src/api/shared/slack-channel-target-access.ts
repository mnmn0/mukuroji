import type { SlackChannelTarget } from '@mukuroji/contracts'
import { ProjectDataError } from '../../modules/directory'
import {
  canAccessAssignedProject,
  hasEnterprisePermissionAtResource,
  requireTeamPermission,
  type WorkspacePrincipal,
} from './project-access'

/**
 * Reports whether the caller is at least a viewer of a channel's Team or Project. Enterprise roles
 * are evaluated at the channel's target, not at the Work Item the request was authorized for.
 *
 * @param principal - Caller.
 * @param target - Channel target.
 * @returns Whether the caller may read the channel.
 */
export async function canReadSlackChannelTarget(principal: WorkspacePrincipal, target: SlackChannelTarget): Promise<boolean> {
  // The authenticated principal's Enterprise grants are scoped to the Work Item's Project, so
  // evaluate the roles again at the channel's own Team or Project.
  if (principal.enterpriseAuthorizationEvaluation !== undefined && !principal.isSystemAdmin) {
    const allowed = hasEnterprisePermissionAtResource(principal, 'work-items.read', target.kind === 'team'
      ? { workspaceId: principal.directoryId, kind: 'team', targetId: target.teamId }
      : { workspaceId: principal.directoryId, kind: 'project', targetId: target.projectId, parentTeamId: target.teamId })
    if (!allowed) return false
    // Without legacy Project roles, the Enterprise roles decide alone.
    if (principal.enterpriseLegacyProjectAccessSuppressed === true) return true
  }
  try {
    const context = await requireTeamPermission(principal, target.teamId, 'viewer')
    return target.kind === 'team' || canAccessAssignedProject(principal, context, target.projectId, 'viewer')
  } catch (error) {
    if (error instanceof ProjectDataError && (error.status === 403 || error.status === 404)) return false
    throw error
  }
}
