import { expect, test } from 'bun:test'
import type { EnterpriseIdentitySnapshot } from '@mukuroji/contracts'
import type { WorkspacePrincipal } from './project-access'
import { canReadGitHubRepositoryLink } from './github-repository-link-access'
import { canReadSlackChannelTarget } from './slack-channel-target-access'

/**
 * Builds an Enterprise member who views the given Projects of one Team.
 *
 * @param projectIds - Projects the member views.
 * @returns The principal, with grants listed only for the first Project as a scoped request has.
 */
function enterpriseViewer(projectIds: readonly string[]): WorkspacePrincipal {
  const assignments: EnterpriseIdentitySnapshot['roleAssignments'] = projectIds.map((projectId, index) => ({
    workspaceId: 'workspace-1',
    assignmentId: `assignment-${index}`,
    principalKind: 'member',
    principalId: 'member-1',
    roleId: 'project:viewer',
    scope: { kind: 'project', workspaceId: 'workspace-1', targetId: projectId, parentTeamId: 'team-1' },
    source: 'direct',
  }))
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
      version: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
    workspaceRole: 'member',
    workspaceMemberStatus: 'active',
    enterpriseProjectAccesses: [{ teamId: 'team-1', projectId: 'project-p', role: 'viewer' }],
    enterpriseLegacyProjectAccessSuppressed: true,
    enterpriseAuthorizationEvaluation: {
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
    },
  }
}

test('an Enterprise viewer reads a channel mapped to another Project they view, and not one they do not', async () => {
  const target = { kind: 'project', teamId: 'team-1', projectId: 'project-q' } as const
  expect(await canReadSlackChannelTarget(enterpriseViewer(['project-p', 'project-q']), target)).toBe(true)
  expect(await canReadSlackChannelTarget(enterpriseViewer(['project-p']), target)).toBe(false)
})

test('evaluates Enterprise roles at a GitHub repository link\'s own Project or Team', async () => {
  const projectLink = { teamId: 'team-1', projectId: 'project-q' }
  expect(await canReadGitHubRepositoryLink(enterpriseViewer(['project-p', 'project-q']), projectLink)).toBe(true)
  expect(await canReadGitHubRepositoryLink(enterpriseViewer(['project-p']), projectLink)).toBe(false)
  // Project roles do not reach a repository linked to the whole Team.
  expect(await canReadGitHubRepositoryLink(enterpriseViewer(['project-p']), { teamId: 'team-1' })).toBe(false)
})
