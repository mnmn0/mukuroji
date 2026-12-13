import { expect, test } from 'bun:test'
import type { EnterpriseRoleAssignment, EnterpriseRoleId } from '@mukuroji/contracts'
import { addEnterpriseProjectManagers } from './workload-overload-managers'

/**
 * Builds a direct member assignment of a built-in role in the test Workspace.
 *
 * @param principalId - Member receiving the role.
 * @param roleId - Role to assign.
 * @param scope - Project or Team the role covers.
 * @param principalKind - Member, or a directory group.
 * @returns The assignment.
 */
function assignment(
  principalId: string,
  roleId: EnterpriseRoleId,
  scope: EnterpriseRoleAssignment['scope'],
  principalKind: EnterpriseRoleAssignment['principalKind'] = 'member',
): EnterpriseRoleAssignment {
  return { workspaceId: 'w', assignmentId: `${principalId}-${roleId}-${scope.targetId}`, principalKind, principalId, roleId, scope, source: 'direct' }
}

test('adds Project-scoped Enterprise managers to the roster, not Team-wide managers or groups', () => {
  const rosters = [{
    workspaceId: 'w',
    teamId: 'core',
    projects: [
      { projectId: 'web', writers: [{ memberKey: 'dev@example.com' }], managerMemberKeys: ['pm@example.com'] },
      { projectId: 'api', writers: [{ memberKey: 'dev@example.com' }], managerMemberKeys: [] },
    ],
  }]
  /**
   * Builds a Project scope of the core Team.
   *
   * @param targetId - Project ID.
   * @returns The Project scope.
   */
  const project = (targetId: string): EnterpriseRoleAssignment['scope'] => ({ workspaceId: 'w', kind: 'project', targetId, parentTeamId: 'core' })

  const result = addEnterpriseProjectManagers(rosters, {
    // A role that manages the Project without reading its Work Items could not be delivered to.
    customRoles: [{
      workspaceId: 'w',
      roleId: 'custom:budget-owner',
      name: 'Budget owner',
      permissions: ['projects.read', 'projects.manage'],
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    roleAssignments: [
      assignment('budget@example.com', 'custom:budget-owner', project('api')),
      assignment('Lead@Example.com', 'project:manager', project('web')),
      assignment('pm@example.com', 'project:manager', project('web')),
      assignment('viewer@example.com', 'project:viewer', project('api')),
      assignment('team-admin@example.com', 'project:manager', { workspaceId: 'w', kind: 'team', targetId: 'core' }),
      assignment('group-1', 'project:manager', project('api'), 'directory-group'),
    ],
  })

  expect(result.map((roster) => roster.projects.map((item) => [item.projectId, item.managerMemberKeys]))).toEqual([[
    ['web', ['lead@example.com', 'pm@example.com']],
    ['api', []],
  ]])
  // The rosters read for weekly reports are left as they were.
  expect(rosters[0]?.projects[0]?.managerMemberKeys).toEqual(['pm@example.com'])
})
