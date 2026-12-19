import { describe, expect, test } from 'bun:test'
import type { EnterpriseIdentitySnapshot } from '@mukuroji/contracts'
import type { ProjectDirectoryTeamResponse } from '../../modules/directory'
import type { EnterpriseAuthorizationEvaluationSnapshot } from './enterprise-access'
import type { WorkspacePrincipal } from './project-access'
import { createListedWorkItemEditCheck, requireAssignedProjectAcceptsNewWorkItems } from './work-item-access'
import type { TeamPermissionContext } from './workspace-access'

/** Project directory port the assigned-Project lifecycle check reads in these tests. */
type ProjectDirectoryPort = NonNullable<Parameters<typeof requireAssignedProjectAcceptsNewWorkItems>[3]>

const closedTeam = {
  id: 'core-team',
  name: 'Core Team',
  expanded: true,
  projects: [{ id: 'refero', name: 'Refero', tone: 'blue', lifecycleState: 'closed' }],
} as ProjectDirectoryTeamResponse

describe('requireAssignedProjectAcceptsNewWorkItems', () => {
  test('leaves the decision to the commit-time fence so a committed create can still be replayed', async () => {
    const fence = { ConditionCheck: { TableName: 'DirectoryTable', Key: {}, ConditionExpression: 'x' } }
    const projectDirectory = {
      createNewWorkItemProjectConditionCheck: async () => fence,
    } as unknown as ProjectDirectoryPort

    expect(await requireAssignedProjectAcceptsNewWorkItems('workspace-1', closedTeam, 'refero', projectDirectory))
      .toEqual({ newWorkItemProjectConditionCheck: fence })
  })

  test('rejects from the directory snapshot when no fence can be built', async () => {
    await expect(requireAssignedProjectAcceptsNewWorkItems(
      'workspace-1',
      closedTeam,
      'refero',
      {} as ProjectDirectoryPort,
    )).rejects.toMatchObject({ status: 409, code: 'ProjectClosedForNewWorkItems' })
    expect(await requireAssignedProjectAcceptsNewWorkItems('workspace-1', closedTeam, undefined, {} as ProjectDirectoryPort))
      .toEqual({})
  })
})

const listTeam: ProjectDirectoryTeamResponse = {
  id: 'team-1',
  name: 'Core',
  expanded: true,
  projects: [
    { id: 'project-1', name: 'Alpha', lifecycleState: 'active' },
    { id: 'project-2', name: 'Beta', lifecycleState: 'active' },
  ],
}

/**
 * Builds a Team context as a list read resolves it: every Project at the viewer role.
 *
 * @returns The read-level context.
 */
function readContext(): TeamPermissionContext {
  return {
    team: listTeam,
    directory: { teams: [listTeam] },
    projectAccesses: listTeam.projects.map((project) => ({ teamId: listTeam.id, projectId: project.id, role: 'viewer' })),
  }
}

/**
 * Builds an Enterprise member who holds one Project role through a role assignment.
 *
 * @param roleId - Project role the member holds on `project-1`.
 * @returns The principal.
 */
function enterpriseMember(roleId: 'project:member' | 'project:viewer'): WorkspacePrincipal {
  const assignments: EnterpriseIdentitySnapshot['roleAssignments'] = [{
    workspaceId: 'workspace-1',
    assignmentId: 'assignment-1',
    principalKind: 'member',
    principalId: 'member-1',
    roleId,
    scope: { kind: 'project', workspaceId: 'workspace-1', targetId: 'project-1', parentTeamId: listTeam.id },
    source: 'direct',
  }]
  const evaluation: EnterpriseAuthorizationEvaluationSnapshot = {
    // An authoritative Enterprise Workspace grants by role assignments alone.
    principal: { kind: 'member', principalId: 'member-1', directoryGroupIds: [], workspaceRole: 'member', includeWorkspaceRolePermissions: false },
    snapshot: {
      workspaceId: 'workspace-1',
      identityProviders: [],
      domains: [],
      customRoles: [],
      groupMappings: [],
      roleAssignments: assignments,
      scimUsers: [],
      scimGroups: [],
      scimCredentials: [],
      serviceAccounts: [],
      breakGlassAccounts: [],
      provisioningRuns: [],
      provisioningLogs: [],
    },
    assignments,
    groupMappings: [],
  }
  return {
    directoryId: 'workspace-1',
    userKey: 'member@example.com',
    actorId: 'member-1',
    isSystemAdmin: false,
    groups: [],
    principalKind: 'member',
    workspaceMember: {
      id: 'member-1',
      memberKey: 'member@example.com',
      email: 'member@example.com',
      role: 'member',
      status: 'active',
      version: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
    workspaceRole: 'member',
    workspaceMemberStatus: 'active',
    // The list is a read route, so the request carries only the read grant's permissions.
    enterprisePermissions: ['work-items.read'],
    enterpriseAuthorizationEvaluation: evaluation,
  }
}

describe('createListedWorkItemEditCheck', () => {
  test('reads an Enterprise writer from the write grant, not the read-level list roles', () => {
    const canEdit = createListedWorkItemEditCheck(enterpriseMember('project:member'))
    expect(canEdit(readContext(), 'project-1')).toBe(true)
    expect(canEdit(readContext(), 'project-2')).toBe(false)
    // A Work Item without a Project needs the Team member role, which a writer of one of its Projects holds.
    expect(canEdit(readContext(), undefined)).toBe(true)
  })

  test('keeps an Enterprise Project viewer read-only', () => {
    const canEdit = createListedWorkItemEditCheck(enterpriseMember('project:viewer'))
    expect(canEdit(readContext(), 'project-1')).toBe(false)
    expect(canEdit(readContext(), undefined)).toBe(false)
  })
})
