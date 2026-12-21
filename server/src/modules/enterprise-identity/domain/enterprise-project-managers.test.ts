import { expect, test } from 'bun:test'
import type { EnterpriseIdentitySnapshot, EnterpriseRoleAssignment } from '@mukuroji/contracts'
import { evaluateEnterpriseProjectManager, listEnterpriseProjectManagerKeys, listEnterpriseTeamManagerKeys } from './enterprise-project-managers'

/**
 * Builds a role assignment of the test Workspace.
 *
 * @param principalId - Member or group receiving the role.
 * @param overrides - Fields to change.
 * @returns The assignment.
 */
function assignment(principalId: string, overrides: Partial<EnterpriseRoleAssignment> = {}): EnterpriseRoleAssignment {
  return {
    workspaceId: 'w',
    assignmentId: `${principalId}-${overrides.roleId ?? 'project:manager'}`,
    principalKind: 'member',
    principalId,
    roleId: 'project:manager',
    scope: { workspaceId: 'w', kind: 'project', targetId: 'p', parentTeamId: 't' },
    source: 'direct',
    ...overrides,
  }
}

test('lists members whose role manages the Project or its Team, once each', () => {
  const snapshot = {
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
      assignment('manager@example.com'),
      assignment('manager@example.com', { assignmentId: 'again' }),
      assignment('custom@example.com', { roleId: 'custom:budget-owner', scope: { workspaceId: 'w', kind: 'team', targetId: 't' } }),
      assignment('member@example.com', { roleId: 'project:member' }),
      assignment('group', { principalKind: 'directory-group' }),
      assignment('other-team@example.com', { scope: { workspaceId: 'w', kind: 'project', targetId: 'p', parentTeamId: 'other' } }),
      assignment('other-project@example.com', { scope: { workspaceId: 'w', kind: 'project', targetId: 'q', parentTeamId: 't' } }),
    ],
  } satisfies Pick<EnterpriseIdentitySnapshot, 'customRoles' | 'roleAssignments'>
  expect(listEnterpriseProjectManagerKeys(snapshot, 't', 'p')).toEqual(['manager@example.com', 'custom@example.com'])
  // Limited to the Project itself, a Team-wide manager is left out.
  expect(listEnterpriseProjectManagerKeys(snapshot, 't', 'p', { projectScopeOnly: true })).toEqual(['manager@example.com'])
  // The custom role manages but cannot read Work Items, so requiring that leaves it out.
  expect(listEnterpriseProjectManagerKeys(snapshot, 't', 'p', { alsoRequired: ['work-items.read'] })).toEqual(['manager@example.com'])
  // A second role that reads the Project's Work Items completes it, as a request combines the member's roles.
  const combined = {
    ...snapshot,
    roleAssignments: [...snapshot.roleAssignments, assignment('custom@example.com', { roleId: 'project:viewer' })],
  }
  expect(listEnterpriseProjectManagerKeys(combined, 't', 'p', { alsoRequired: ['work-items.read'] }))
    .toEqual(['manager@example.com', 'custom@example.com'])
  // A further permission held only on another Project does not count.
  const elsewhere = {
    ...snapshot,
    roleAssignments: [...snapshot.roleAssignments, assignment('custom@example.com', {
      roleId: 'project:viewer', scope: { workspaceId: 'w', kind: 'project', targetId: 'q', parentTeamId: 't' },
    })],
  }
  expect(listEnterpriseProjectManagerKeys(elsewhere, 't', 'p', { alsoRequired: ['work-items.read'] })).toEqual(['manager@example.com'])
})

test('lists members whose role manages the Team itself, once each', () => {
  const teamScope = { workspaceId: 'w', kind: 'team', targetId: 't' } satisfies EnterpriseRoleAssignment['scope']
  const snapshot = {
    customRoles: [{
      workspaceId: 'w',
      roleId: 'custom:team-admin',
      name: 'Team admin',
      permissions: ['teams.read', 'teams.manage'],
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    roleAssignments: [
      assignment('lead@example.com', { roleId: 'team:manager', scope: teamScope }),
      assignment('lead@example.com', { assignmentId: 'again', roleId: 'team:manager', scope: teamScope }),
      assignment('custom@example.com', { roleId: 'custom:team-admin', scope: teamScope }),
      // A Project manager, a Team member, a group, and another Team's manager do not manage this Team.
      assignment('project@example.com'),
      assignment('member@example.com', { roleId: 'team:member', scope: teamScope }),
      assignment('group', { principalKind: 'directory-group', roleId: 'team:manager', scope: teamScope }),
      assignment('other-team@example.com', { roleId: 'team:manager', scope: { workspaceId: 'w', kind: 'team', targetId: 'other' } }),
    ],
  } satisfies Pick<EnterpriseIdentitySnapshot, 'customRoles' | 'roleAssignments'>
  expect(listEnterpriseTeamManagerKeys(snapshot, 't')).toEqual(['lead@example.com', 'custom@example.com'])
  // The custom role manages the Team but cannot write Work Items, so requiring that leaves it out.
  expect(listEnterpriseTeamManagerKeys(snapshot, 't', { alsoRequired: ['work-items.write'] })).toEqual(['lead@example.com'])
  // A second role at the Team that writes Work Items completes it; one on a single Project does not
  // reach a Work Item without a Project.
  const combined = {
    ...snapshot,
    roleAssignments: [...snapshot.roleAssignments, assignment('custom@example.com', { roleId: 'team:member', scope: teamScope })],
  }
  expect(listEnterpriseTeamManagerKeys(combined, 't', { alsoRequired: ['work-items.write'] })).toEqual(['lead@example.com', 'custom@example.com'])
  const projectOnly = {
    ...snapshot,
    roleAssignments: [...snapshot.roleAssignments, assignment('custom@example.com', { roleId: 'project:member' })],
  }
  expect(listEnterpriseTeamManagerKeys(projectOnly, 't', { alsoRequired: ['work-items.write'] })).toEqual(['lead@example.com'])
  // Evaluated on that Project, as for a Work Item in it, the Project-scoped writer role completes it;
  // on another Project of the Team it does not.
  expect(listEnterpriseTeamManagerKeys(projectOnly, 't', { alsoRequired: ['work-items.write'], alsoRequiredOnProjectId: 'p' }))
    .toEqual(['lead@example.com', 'custom@example.com'])
  expect(listEnterpriseTeamManagerKeys(projectOnly, 't', { alsoRequired: ['work-items.write'], alsoRequiredOnProjectId: 'other' }))
    .toEqual(['lead@example.com'])
})

test('evaluates a member against the Enterprise roles that govern them', () => {
  const snapshot = (roleAssignments: EnterpriseRoleAssignment[]): EnterpriseIdentitySnapshot => ({
    workspaceId: 'w', identityProviders: [], domains: [], customRoles: [], groupMappings: [], roleAssignments,
    scimUsers: [], scimGroups: [], scimCredentials: [], serviceAccounts: [], breakGlassAccounts: [],
    provisioningRuns: [], provisioningLogs: [],
  })
  expect(evaluateEnterpriseProjectManager(snapshot([]), 'a@example.com', 't', 'p')).toBe('not-governed')
  expect(evaluateEnterpriseProjectManager(snapshot([assignment('a@example.com')]), 'A@example.com', 't', 'p')).toBe('manager')
  expect(evaluateEnterpriseProjectManager(snapshot([assignment('a@example.com', { roleId: 'project:viewer' })]), 'a@example.com', 't', 'p')).toBe('not-manager')
  expect(evaluateEnterpriseProjectManager(snapshot([assignment('a@example.com')]), 'a@example.com', 'other', 'p')).toBe('not-manager')
  // A further required permission is checked on its own, so another role of the member may grant it.
  /**
   * Builds a snapshot where the member holds a custom role that manages the Project without writing its
   * Work Items.
   *
   * @param extra - Further role assignments of the Workspace.
   * @returns The snapshot.
   */
  const steward = (extra: EnterpriseRoleAssignment[]): EnterpriseIdentitySnapshot => ({
    ...snapshot([assignment('a@example.com', { roleId: 'custom:steward' }), ...extra]),
    customRoles: [{ workspaceId: 'w', roleId: 'custom:steward', name: 'Steward', permissions: ['projects.read', 'projects.manage'],
      guestAssignable: false, revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
  })
  expect(evaluateEnterpriseProjectManager(steward([]), 'a@example.com', 't', 'p')).toBe('manager')
  expect(evaluateEnterpriseProjectManager(steward([]), 'a@example.com', 't', 'p', ['work-items.write'])).toBe('not-manager')
  expect(evaluateEnterpriseProjectManager(steward([assignment('a@example.com', { roleId: 'project:member' })]), 'a@example.com', 't', 'p', ['work-items.write']))
    .toBe('manager')
  // A role given to a group that only a sign-in reveals could change either answer.
  const group = assignment('group-1', { principalKind: 'directory-group' })
  expect(evaluateEnterpriseProjectManager(snapshot([group]), 'a@example.com', 't', 'p')).toBe('unknown')
  expect(evaluateEnterpriseProjectManager(snapshot([group, assignment('a@example.com', { roleId: 'project:viewer' })]), 'a@example.com', 't', 'p')).toBe('unknown')
})
