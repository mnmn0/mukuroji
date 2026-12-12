import {
  type DocumentDetail,
  type EnterprisePermissionId,
  type EnterpriseRoleAssignment,
} from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import { type ProjectAccessEntry, type ProjectDirectoryResponse } from '../../modules/directory'
import { DocumentError, type GetDocumentRequest } from '../../modules/documents'
import { resolveDocumentCapabilities } from '../../modules/documents/domain/document-access'
import { InMemoryEnterpriseIdentityClient } from '../../modules/enterprise-identity/enterprise-identity'
import { createDefaultEnterpriseSecurityPolicy } from '../../modules/enterprise-identity/enterprise-security-view'
import { canMemberReadDocument, type MemberDocumentAccessDependencies } from './member-document-access'
import { createMemberWorkItemVisibilityReads } from './member-work-item-visibility'

const WORKSPACE_ID = 'workspace-1'

const DIRECTORY: ProjectDirectoryResponse = {
  teams: [{
    id: 'core-team',
    name: 'Core',
    expanded: true,
    projects: [
      { id: 'refero', name: 'Refero', tone: 'blue', lifecycleState: 'active' },
      { id: 'docs', name: 'Docs', tone: 'green', lifecycleState: 'active' },
    ],
  }],
}

/** A Document in the Docs Project that inherits the Project's access. */
const DOCUMENT: DocumentDetail = {
  schemaVersion: 1,
  id: 'document-1',
  kind: 'page',
  scope: { type: 'project', projectId: 'docs' },
  title: 'Design spec',
  position: 'a0',
  revision: 1,
  permission: { mode: 'inherit', memberGrants: [] },
  relations: [],
  favorite: false,
  capabilities: {
    canView: false,
    canEdit: false,
    canComment: false,
    canShare: false,
    canManagePermissions: false,
    canArchive: false,
    canRestore: false,
    canExport: false,
  },
  createdByUserId: 'owner@example.com',
  updatedByUserId: 'owner@example.com',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  blocks: [],
}

/** Inputs for one fake dependency set. */
type FakeOptions = {
  /** Legacy Project membership rows of the member. */
  legacyAccesses?: ProjectAccessEntry[]
  /** Enterprise role assignments in the snapshot. */
  roleAssignments?: EnterpriseRoleAssignment[]
  /** Permission ceiling of a configured external access policy; no policy without it. */
  externalPermissionCeiling?: EnterprisePermissionId[]
  /** Whether the configured policy lets members outside the verified domains in. */
  allowExternalCollaborators?: boolean
  /** Whether the member is a system administrator. */
  systemAdmin?: boolean
  /** Project that owns the Document; defaults to the Docs Project. */
  documentProjectId?: string
}

/**
 * Builds fake ports whose Document read applies the real Document access policy.
 *
 * @param options - Legacy rows, Enterprise assignments, and the external access policy.
 * @returns Dependencies for the Document check.
 */
function createDependencies(options: FakeOptions = {}): MemberDocumentAccessDependencies {
  const identity = new InMemoryEnterpriseIdentityClient()
  return {
    cognito: {
      isSystemAdmin: async () => options.systemAdmin ?? false,
      getUserGroups: async () => [],
    },
    enterpriseIdentity: {
      getSnapshot: async (workspaceId) => ({
        ...await identity.getSnapshot(workspaceId),
        roleAssignments: options.roleAssignments ?? [],
        domains: [{
          workspaceId,
          domainId: 'domain-1',
          domain: 'example.com',
          status: 'verified',
          verificationRecordName: '_mukuroji.example.com',
          enforceSso: false,
          revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        }],
        ...(options.externalPermissionCeiling
          ? {
              policy: {
                ...createDefaultEnterpriseSecurityPolicy(workspaceId),
                externalAccess: {
                  ...createDefaultEnterpriseSecurityPolicy(workspaceId).externalAccess,
                  permissionCeiling: options.externalPermissionCeiling,
                  allowExternalCollaborators: options.allowExternalCollaborators ?? true,
                },
              },
            }
          : {}),
      }),
    },
    projectDirectory: {
      getProjectDirectory: async () => DIRECTORY,
      getProjectAccessList: async () => options.legacyAccesses ?? [],
    },
    documents: {
      /**
       * Reads the test Document with the real access policy applied to the given access.
       *
       * @param request - Read request with the access to check.
       * @returns The Document with its capabilities.
       * @throws DocumentError 403 when the access cannot view the Document.
       */
      async get(request: GetDocumentRequest) {
        const { access } = request
        const projectId = options.documentProjectId ?? 'docs'
        const document: DocumentDetail = { ...DOCUMENT, scope: { type: 'project', projectId } }
        const projectRole = access.projectRoles?.[projectId]
        const capabilities = resolveDocumentCapabilities({
          principal: {
            memberKey: access.memberKey,
            workspaceRole: access.workspaceRole,
            isSystemAdmin: access.isSystemAdmin === true,
          },
          document,
          ...(projectRole === undefined ? {} : { projectRole }),
          ...(access.restrictToAuthorizedScopes === undefined
            ? {}
            : { restrictToAuthorizedScopes: access.restrictToAuthorizedScopes }),
          ...(access.workspaceScopeRole === undefined ? {} : { workspaceScopeRole: access.workspaceScopeRole }),
        })
        if (!capabilities.canView) throw new DocumentError(403, 'DocumentViewDenied', 'Denied.')
        return { ...document, capabilities }
      },
    },
  }
}

/**
 * Runs the check for one member.
 *
 * @param email - Member email, which decides whether the member is external.
 * @param options - Fake dependency inputs.
 * @returns Whether the member can read the Document.
 */
function check(email: string, options: FakeOptions = {}) {
  const dependencies = createDependencies(options)
  return canMemberReadDocument(
    { memberKey: email, email, role: 'member' },
    WORKSPACE_ID,
    DOCUMENT.id,
    dependencies,
    createMemberWorkItemVisibilityReads(WORKSPACE_ID, dependencies),
  )
}

test('uses legacy Project membership for an internal member without Enterprise roles', async () => {
  expect(await check('sato@example.com')).toBe(false)
  expect(await check('sato@example.com', {
    legacyAccesses: [{ projectId: 'docs', teamId: 'core-team', role: 'viewer' }],
  })).toBe(true)
})

test('reads a Project role whose ID matches an Object prototype property', async () => {
  expect(await check('sato@example.com', {
    documentProjectId: 'constructor',
    legacyAccesses: [{ projectId: 'constructor', teamId: 'core-team', role: 'viewer' }],
  })).toBe(true)
})

test('evaluates an external member under a configured policy as request time does', async () => {
  // No Enterprise assignment and no legacy membership in the Docs Project: the Workspace role,
  // capped by the external ceiling, decides as it does for the member's own requests.
  expect(await check('partner@outside.test', {
    externalPermissionCeiling: ['workspace.read', 'documents.read', 'work-items.read'],
  })).toBe(true)
  expect(await check('partner@outside.test', {
    externalPermissionCeiling: ['workspace.read', 'work-items.read'],
  })).toBe(false)
})

test('uses only Enterprise Document permissions when Enterprise decides for the member', async () => {
  /**
   * Builds a project viewer assignment for the reviewer.
   *
   * @param projectId - Project the role applies to.
   * @returns The role assignment.
   */
  const projectRole = (projectId: string): EnterpriseRoleAssignment => ({
    workspaceId: WORKSPACE_ID,
    assignmentId: `assignment-${projectId}`,
    principalKind: 'member',
    principalId: 'sato@example.com',
    roleId: 'project:viewer',
    scope: { workspaceId: WORKSPACE_ID, kind: 'project', targetId: projectId },
    source: 'direct',
  })
  const legacyAccesses: ProjectAccessEntry[] = [{ projectId: 'docs', teamId: 'core-team', role: 'manager' }]

  expect(await check('sato@example.com', { roleAssignments: [projectRole('refero')], legacyAccesses })).toBe(false)
  expect(await check('sato@example.com', { roleAssignments: [projectRole('docs')] })).toBe(true)
})

test('lets a system administrator past the Document ACL but not past the Workspace boundary', async () => {
  // No permission reaches the Docs Project, so only the administrator override can allow.
  expect(await check('sato@example.com', { systemAdmin: true })).toBe(true)
  expect(await check('partner@outside.test', {
    systemAdmin: true,
    externalPermissionCeiling: ['workspace.read', 'documents.read'],
    allowExternalCollaborators: false,
  })).toBe(false)
})
