import type { EnterpriseIdentitySnapshot, EnterprisePermissionId, EnterpriseRoleAssignment } from '@mukuroji/contracts'
import {
  evaluateEnterpriseAccess,
  resolveEnterpriseDirectoryPrincipal,
  resolveEnterpriseRolePermissions,
} from './enterprise-authorization'

/**
 * Tells whether a role assignment makes a member a manager of one Project: a direct member
 * assignment of a role that grants `projects.manage` on that Project or on the Team that owns it.
 *
 * A directory group assignment is left out because group membership is known only from the
 * member's current sign-in, which a background job does not have.
 *
 * @param snapshot - Enterprise state of the Workspace.
 * @param assignment - Role assignment to test.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param projectScopeOnly - Whether only assignments scoped to the Project itself count.
 * @returns Whether the assignment grants manager access to the Project.
 */
function grantsProjectManagement(
  snapshot: Pick<EnterpriseIdentitySnapshot, 'customRoles'>,
  assignment: EnterpriseRoleAssignment,
  teamId: string,
  projectId: string,
  projectScopeOnly: boolean,
): boolean {
  if (assignment.principalKind !== 'member') return false
  const { scope } = assignment
  const inScope = scope.kind === 'project'
    ? scope.targetId === projectId && scope.parentTeamId === teamId
    : !projectScopeOnly && scope.kind === 'team' && scope.targetId === teamId
  return inScope && resolveEnterpriseRolePermissions(snapshot.customRoles, assignment.roleId).includes('projects.manage')
}

/**
 * Tells whether a manager's direct member assignments, taken together, grant every further required
 * permission at a resource, as a request combines all of a member's roles. The management grant that
 * selected the member may come from one role and a required permission from another. Directory group
 * assignments are left out, as in {@link listEnterpriseProjectManagerKeys}.
 *
 * @param snapshot - Enterprise state of the Workspace.
 * @param manager - Assignment that made the member a manager; names the member and the Workspace.
 * @param required - Permissions the member must hold at the resource.
 * @param resource - Team or Project to evaluate at.
 * @returns Whether the member's direct roles grant every required permission there.
 */
function holdsByDirectRoles(
  snapshot: Pick<EnterpriseIdentitySnapshot, 'customRoles' | 'roleAssignments'>,
  manager: EnterpriseRoleAssignment,
  required: readonly EnterprisePermissionId[],
  resource: { kind: 'team'; targetId: string } | { kind: 'project'; targetId: string; parentTeamId: string },
): boolean {
  // Nothing further is required, so the member's assignments need not be gone through at all.
  if (required.length === 0) return true
  const assignments = snapshot.roleAssignments.filter((assignment) => assignment.principalKind === 'member')
  return required.every((permission) => evaluateEnterpriseAccess({
    permission,
    principal: {
      kind: 'member',
      principalId: manager.principalId,
      directoryGroupIds: [],
      includeWorkspaceRolePermissions: false,
      systemAdministrator: false,
    },
    assignments,
    customRoles: snapshot.customRoles,
    groupMappings: [],
    resource: { workspaceId: manager.workspaceId, ...resource },
  }).allowed)
}

/**
 * Lists the members an Enterprise role makes managers of a Project (ADR 0105).
 *
 * @param snapshot - Enterprise state of the Workspace.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param options - Narrows the assignments that count.
 * @param options.projectScopeOnly - Leaves out Team-wide assignments, so only managers of this
 *   Project itself are listed.
 * @param options.alsoRequired - Permissions the manager must also hold on the Project, from any of
 *   their direct roles.
 * @returns Member keys of the managers, without duplicates.
 */
export function listEnterpriseProjectManagerKeys(
  snapshot: Pick<EnterpriseIdentitySnapshot, 'customRoles' | 'roleAssignments'>,
  teamId: string,
  projectId: string,
  options: {
    /** Leaves out Team-wide assignments, so only managers of the Project itself are listed. */
    projectScopeOnly?: boolean
    /** Permissions the manager must also hold on the Project, from any of their direct roles. */
    alsoRequired?: readonly EnterprisePermissionId[]
  } = {},
): string[] {
  const projectScopeOnly = options.projectScopeOnly === true
  const alsoRequired = options.alsoRequired ?? []
  return [...new Set(snapshot.roleAssignments
    .filter((assignment) => grantsProjectManagement(snapshot, assignment, teamId, projectId, projectScopeOnly) &&
      holdsByDirectRoles(snapshot, assignment, alsoRequired, { kind: 'project', targetId: projectId, parentTeamId: teamId }))
    .map((assignment) => assignment.principalId))]
}

/**
 * Lists the members an Enterprise role makes managers of a Team as a whole: a direct member
 * assignment at the Team of a role that grants `teams.manage`, the grant a request checks for Team
 * manager access. Such a member manages every Project of the Team and the Work Items without a
 * Project, also while the Team has no Project. Directory group assignments are left out, as in
 * {@link listEnterpriseProjectManagerKeys}.
 *
 * @param snapshot - Enterprise state of the Workspace.
 * @param teamId - Team ID.
 * @param options - Narrows the assignments that count.
 * @param options.alsoRequired - Permissions the manager must also hold, from any of their direct
 *   roles, on the Team or on the Project that `alsoRequiredOnProjectId` names.
 * @param options.alsoRequiredOnProjectId - Project of the Team on which `alsoRequired` is evaluated
 *   instead of the Team, so a grant scoped to that Project counts.
 * @returns Member keys of the managers, without duplicates.
 */
export function listEnterpriseTeamManagerKeys(
  snapshot: Pick<EnterpriseIdentitySnapshot, 'customRoles' | 'roleAssignments'>,
  teamId: string,
  options: {
    /** Permissions the manager must also hold, from any of their direct roles, where they are evaluated. */
    alsoRequired?: readonly EnterprisePermissionId[]
    /** Project of the Team to evaluate `alsoRequired` on; the Team itself when omitted. */
    alsoRequiredOnProjectId?: string
  } = {},
): string[] {
  const alsoRequired = options.alsoRequired ?? []
  const resource: Parameters<typeof holdsByDirectRoles>[3] = options.alsoRequiredOnProjectId === undefined
    ? { kind: 'team', targetId: teamId }
    : { kind: 'project', targetId: options.alsoRequiredOnProjectId, parentTeamId: teamId }
  return [...new Set(snapshot.roleAssignments
    .filter((assignment) =>
      assignment.principalKind === 'member' && assignment.scope.kind === 'team' && assignment.scope.targetId === teamId &&
      resolveEnterpriseRolePermissions(snapshot.customRoles, assignment.roleId).includes('teams.manage') &&
      holdsByDirectRoles(snapshot, assignment, alsoRequired, resource))
    .map((assignment) => assignment.principalId))]
}

/** Whether an Enterprise role decides that a member manages a Project, as far as a background job can tell. */
export type EnterpriseProjectManagerStatus =
  /** No Enterprise role governs the member, so the Project member rows decide. */
  | 'not-governed'
  /** An Enterprise role grants `projects.manage`, and any further required permission, on the Project. */
  | 'manager'
  /** The member's Enterprise roles do not grant `projects.manage`, or a further required permission, on the Project. */
  | 'not-manager'
  /** The answer depends on directory groups known only from the member's sign-in. */
  | 'unknown'

/**
 * Evaluates, without the member's sign-in, whether the Enterprise roles that govern a member make
 * them a manager of a Project. It applies the same authority rule as notification delivery: a
 * member is governed once the directory manages them, a role is assigned to them, or one of their
 * directory groups is mapped. Directory group memberships synchronized by SCIM are known here;
 * groups that come only from a sign-in are not, so a refusal that such a group could change is
 * reported as unknown (ADR 0105). Each further required permission is evaluated on its own, as a
 * request checks its route permission apart from `projects.manage`.
 *
 * @param snapshot - Enterprise state of the Workspace.
 * @param memberKey - Member key.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param alsoRequired - Permissions the member must also hold on the Project to count as its manager.
 * @returns The status.
 */
export function evaluateEnterpriseProjectManager(
  snapshot: EnterpriseIdentitySnapshot,
  memberKey: string,
  teamId: string,
  projectId: string,
  alsoRequired: readonly EnterprisePermissionId[] = [],
): EnterpriseProjectManagerStatus {
  const normalized = memberKey.trim().toLowerCase()
  if (!normalized) return 'not-manager'
  const principal = resolveEnterpriseDirectoryPrincipal(snapshot, normalized, [])
  if (principal.deprovisioned) return 'not-manager'
  const signInGroupAssignments = snapshot.roleAssignments.some((assignment) =>
    assignment.principalKind === 'directory-group' && assignment.source !== 'directory-mapping')
  const governed = principal.directoryManaged ||
    principal.compatibleRoleAssignments.some((assignment) =>
      assignment.principalKind === 'member' && assignment.principalId.trim().toLowerCase() === normalized ||
      assignment.principalKind === 'directory-group' && assignment.source === 'directory-mapping') ||
    principal.compatibleGroupMappings.some((mapping) => mapping.enabled)
  if (!governed) return signInGroupAssignments ? 'unknown' : 'not-governed'
  const required: readonly EnterprisePermissionId[] = ['projects.manage', ...alsoRequired]
  const allowed = required.every((permission) => evaluateEnterpriseAccess({
    permission,
    principal: {
      kind: 'member',
      principalId: normalized,
      directoryGroupIds: principal.directoryGroupIds,
      directoryGroupMemberships: principal.directoryGroupMemberships,
      includeWorkspaceRolePermissions: false,
      directPermissions: ['workspace.read'],
      systemAdministrator: false,
    },
    assignments: principal.compatibleRoleAssignments,
    customRoles: snapshot.customRoles,
    groupMappings: principal.compatibleGroupMappings,
    resource: { workspaceId: snapshot.workspaceId, kind: 'project', targetId: projectId, parentTeamId: teamId },
  }).allowed)
  if (allowed) return 'manager'
  return signInGroupAssignments ? 'unknown' : 'not-manager'
}

/**
 * Lists the managers of a Project that a background job may tell, from its Project member rows and
 * the Enterprise state (ADR 0105). A member an Enterprise role governs counts only while that role
 * manages the Project, whatever their manager row says; a member it does not govern counts by their
 * manager row; and the members an Enterprise role makes managers are added. A manager row whose
 * standing depends on sign-in groups is kept, because a background job cannot read those groups: the
 * notification projection reads them and refuses such a member unless their role manages the scope.
 *
 * @param snapshot - Enterprise state of the Workspace.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param legacyManagerKeys - Member keys of the Project's manager rows.
 * @param options - Narrows whom an Enterprise role counts as a manager.
 * @param options.alsoRequired - Permissions an Enterprise manager must also hold on the Project.
 * @returns Trimmed, lower-case member keys, without duplicates.
 */
export function listEffectiveProjectManagerKeys(
  snapshot: EnterpriseIdentitySnapshot,
  teamId: string,
  projectId: string,
  legacyManagerKeys: readonly string[],
  options: {
    /** Permissions an Enterprise manager must also hold on the Project. */
    alsoRequired?: readonly EnterprisePermissionId[]
  } = {},
): string[] {
  /**
   * Normalizes a member key the way the candidates are compared.
   *
   * @param memberKey - Member key.
   * @returns The trimmed, lower-case key.
   */
  const normalize = (memberKey: string) => memberKey.trim().toLowerCase()
  const legacy = new Set(legacyManagerKeys.map(normalize))
  // Candidates are found by the management grant alone; the further permissions are judged below
  // across all of the member's roles, as a request combines them.
  const candidates = new Set([...legacy, ...listEnterpriseProjectManagerKeys(snapshot, teamId, projectId).map(normalize)])
  return [...candidates].filter((memberKey) => {
    if (memberKey === '') return false
    const status = evaluateEnterpriseProjectManager(snapshot, memberKey, teamId, projectId, options.alsoRequired)
    return status === 'manager' || (status !== 'not-manager' && legacy.has(memberKey))
  })
}
