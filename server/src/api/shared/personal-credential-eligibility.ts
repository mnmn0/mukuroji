import type { PersonalCredentialEligibility } from '../../modules/developer-platform'
import { hasEnterprisePermissionAtResource, type WorkspacePrincipal } from './project-access'

/**
 * Decides whether a member's own access lets them issue a personal API key. It mirrors the
 * `work-items.write` rule that guards issuance in Enterprise-managed Workspaces, which is evaluated
 * at the Workspace whatever resource the current route was authorized at.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns Eligibility before the Workspace policy is applied.
 */
export function resolvePersonalCredentialEligibility(principal: WorkspacePrincipal): PersonalCredentialEligibility {
  if (principal.isSystemAdmin) return 'eligible'
  if (principal.workspaceRole === 'guest') return 'guest'
  if (
    principal.enterprisePermissions !== undefined &&
    !hasEnterprisePermissionAtResource(principal, 'work-items.write', { workspaceId: principal.directoryId, kind: 'workspace' })
  ) return 'missing-permission'
  return 'eligible'
}
