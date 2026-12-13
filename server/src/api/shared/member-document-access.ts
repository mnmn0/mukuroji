import { type EnterprisePermissionId } from '@mukuroji/contracts'
import { projectRoleWeights, type ProjectDirectoryResponse } from '../../modules/directory'
import {
  type DocumentAccessContext,
  DocumentError,
  type DocumentProjectRole,
  type DocumentTreePort,
} from '../../modules/documents'
import { type EnterpriseAuthorizationResource } from '../../modules/enterprise-identity'
import { resolveNotificationRecipientBoundary } from '../../modules/notifications'
import { type WorkspaceMember } from '../../modules/workspace-access/workspace-access'
import { resolveEnterpriseDocumentRole } from './enterprise-access'
import {
  type MemberWorkItemVisibilityDependencies,
  type MemberWorkItemVisibilityReads,
  readMemberCognitoGroups,
  readMemberScopeDirectory,
  resolveMemberEnterpriseGrants,
} from './member-work-item-visibility'

/** Ports used to decide whether another Workspace member can read a Document. */
export type MemberDocumentAccessDependencies = MemberWorkItemVisibilityDependencies & {
  /** Reads a Document with an access context, applying its ACL and ancestors. */
  documents: Pick<DocumentTreePort, 'get'>
}

/** Another member's Documents access, before the system-administrator override. */
type MemberDocumentAccess =
  | {
    /** The Workspace refuses the member (deprovisioned or outside the external-access policy). */
    kind: 'blocked'
  }
  | {
    /** The member is allowed in the Workspace, but no permission reaches any Document. */
    kind: 'none'
  }
  | {
    /** The member's permissions, to read a Document with. */
    kind: 'access'
    /** Access context built as for the member's own requests. */
    access: DocumentAccessContext
  }

/** Document permissions that grant a Document role, strongest first. */
const DOCUMENT_PERMISSION_IDS = [
  'documents.manage',
  'documents.write',
  'documents.read',
] as const satisfies readonly EnterprisePermissionId[]

/**
 * Checks whether another active Workspace member can currently read a Document.
 *
 * The member's Documents access is built the way request-time authorization builds it for the
 * member's own requests: Enterprise Document permissions at each scope when Enterprise decides
 * for the member or an external-access policy applies to them, legacy Project roles otherwise,
 * and the external-access boundary in both cases.
 * The Document is then read with that access, so its ACL, private mode, ancestors, and guest cap
 * all apply. A system administrator can always read; Cognito is asked only after the other checks
 * deny.
 *
 * @param member - Active Workspace member being checked.
 * @param workspaceId - Workspace that owns the Document.
 * @param documentId - Document to read.
 * @param dependencies - Ports for Cognito, Enterprise Identity, the Project Directory, and Documents.
 * @param reads - Memoized reads shared by the members of one request.
 * @returns Whether the member can read the Document.
 */
export async function canMemberReadDocument(
  member: Pick<WorkspaceMember, 'email' | 'memberKey' | 'role'>,
  workspaceId: string,
  documentId: string,
  dependencies: MemberDocumentAccessDependencies,
  reads: MemberWorkItemVisibilityReads,
): Promise<boolean> {
  const memberKey = member.memberKey.trim().toLowerCase()
  const resolved = await resolveMemberDocumentAccess(memberKey, member, workspaceId, dependencies, reads)
  // The Workspace refuses this member before any permission, so no administrator override applies.
  if (resolved.kind === 'blocked') return false
  if (
    resolved.kind === 'access' &&
    await canReadDocumentWith(workspaceId, documentId, resolved.access, dependencies)
  ) {
    return true
  }
  if (!await dependencies.cognito.isSystemAdmin(memberKey)) return false
  return await canReadDocumentWith(
    workspaceId,
    documentId,
    { memberKey, workspaceRole: member.role, isSystemAdmin: true },
    dependencies,
  )
}

/**
 * Builds another member's Documents access context without the system-administrator override.
 *
 * @param memberKey - Normalized member key.
 * @param member - Active Workspace member being checked.
 * @param workspaceId - Workspace that owns the Document.
 * @param dependencies - Ports for Cognito, Enterprise Identity, and the Project Directory.
 * @param reads - Memoized directory and snapshot reads.
 * @returns The access context; `blocked` when the Workspace refuses the member outright, as at
 *   request time even for a system administrator; `none` when no permission lets them read.
 */
async function resolveMemberDocumentAccess(
  memberKey: string,
  member: Pick<WorkspaceMember, 'email' | 'role'>,
  workspaceId: string,
  dependencies: MemberWorkItemVisibilityDependencies,
  reads: MemberWorkItemVisibilityReads,
): Promise<MemberDocumentAccess> {
  const snapshot = await reads.snapshot()
  if (snapshot.workspaceId !== workspaceId) return { kind: 'blocked' }
  const boundary = resolveNotificationRecipientBoundary(snapshot, memberKey, member.email, member.role)
  if (!boundary.allowed) return { kind: 'blocked' }
  // A ceiling the Workspace configured binds every route, as for Work Item visibility.
  if (
    boundary.permissionCeiling &&
    snapshot.policy !== undefined &&
    !DOCUMENT_PERMISSION_IDS.some((permission) => boundary.permissionCeiling?.includes(permission))
  ) {
    return { kind: 'none' }
  }

  const activeDirectory = await reads.directory()
  const scopeDirectory = await readMemberScopeDirectory(snapshot, activeDirectory, reads)
  // Cognito groups only match role assignments made directly to a group, so skip the read
  // when the snapshot has none.
  const cognitoGroupIds = snapshot.roleAssignments.some((assignment) =>
    assignment.principalKind === 'directory-group'
  )
    ? await readMemberCognitoGroups(memberKey, dependencies)
    : []
  const grants = resolveMemberEnterpriseGrants(
    memberKey,
    member.role,
    snapshot,
    cognitoGroupIds,
    scopeDirectory,
    boundary,
  )
  if (grants.deprovisioned) return { kind: 'blocked' }
  const base = { memberKey, workspaceRole: member.role }
  // Request-time authorization evaluates an external member under a configured external-access
  // policy with Enterprise and the Workspace role, even without Enterprise assignments; only the
  // rest defer to legacy Project membership.
  const evaluatesEnterprise = grants.authoritative ||
    boundary.permissionCeiling !== undefined && snapshot.policy !== undefined
  if (!evaluatesEnterprise) {
    const accesses = await dependencies.projectDirectory.getProjectAccessList(workspaceId, memberKey)
    const projectRoles = strongestRoles(accesses.flatMap(({ projectId, role }) =>
      role === undefined ? [] : [{ projectId, role }]
    ))
    return { kind: 'access', access: { ...base, projectRoles } }
  }

  /**
   * Resolves the Document role Enterprise grants the member at one scope.
   *
   * @param resource - Workspace or Project scope to evaluate.
   * @returns The strongest Document role, or undefined when no Document permission is granted.
   */
  const roleAt = (resource: EnterpriseAuthorizationResource) => resolveEnterpriseDocumentRole(
    DOCUMENT_PERMISSION_IDS.filter((permission) => grants.evaluate(permission, resource).allowed),
  )
  const workspaceScopeRole = roleAt({ workspaceId, kind: 'workspace' })
  const projectRoles = strongestRoles(listDirectoryProjects(activeDirectory).flatMap(({ teamId, projectId }) => {
    const role = roleAt({ workspaceId, kind: 'project', targetId: projectId, parentTeamId: teamId })
    return role === undefined ? [] : [{ projectId, role }]
  }))
  return {
    kind: 'access',
    access: {
      ...base,
      projectRoles,
      restrictToAuthorizedScopes: true,
      ...(workspaceScopeRole === undefined ? {} : { workspaceScopeRole }),
    },
  }
}

/**
 * Lists every active Project with its owner Team.
 *
 * @param directory - Current active Project Directory.
 * @returns Team and Project ID pairs.
 */
function listDirectoryProjects(directory: ProjectDirectoryResponse) {
  return directory.teams.flatMap((team) =>
    team.projects.map((project) => ({ teamId: team.id, projectId: project.id }))
  )
}

/**
 * Keeps the strongest role of each Project, since a Project ID can repeat across entries. Roles
 * are collected in a Map so a Project ID such as `constructor` never reads an inherited property.
 *
 * @param entries - Project roles, possibly several for one Project.
 * @returns Strongest role by Project ID, as own properties only.
 */
function strongestRoles(
  entries: ReadonlyArray<{ projectId: string; role: DocumentProjectRole }>,
): Record<string, DocumentProjectRole> {
  const roles = new Map<string, DocumentProjectRole>()
  for (const { projectId, role } of entries) {
    const current = roles.get(projectId)
    if (current === undefined || projectRoleWeights[role] > projectRoleWeights[current]) {
      roles.set(projectId, role)
    }
  }
  return Object.fromEntries(roles)
}

/**
 * Reads the Document with an access context and reports whether it is visible.
 *
 * @param workspaceId - Workspace that owns the Document.
 * @param documentId - Document to read.
 * @param access - Access context of the member being checked.
 * @param dependencies - Documents port.
 * @returns Whether the Document exists and the access may view it.
 */
async function canReadDocumentWith(
  workspaceId: string,
  documentId: string,
  access: DocumentAccessContext,
  dependencies: Pick<MemberDocumentAccessDependencies, 'documents'>,
): Promise<boolean> {
  try {
    const document = await dependencies.documents.get({ workspaceId, documentId, access })
    return document.capabilities.canView
  } catch (error) {
    if (error instanceof DocumentError && (error.status === 403 || error.status === 404)) return false
    throw error
  }
}
