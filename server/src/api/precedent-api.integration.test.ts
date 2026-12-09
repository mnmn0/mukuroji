import type { EnterprisePermissionId, PrecedentSearchResponse } from '@mukuroji/contracts'
import { afterEach, expect, test } from 'bun:test'
import { CognitoServiceError } from '../modules/authentication'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeAuthenticatedUser,
  configureFakeProjectClients,
  createAccessToken,
  resetTestApp,
  setTestAppDependencies,
  withTestEnvironment,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

/**
 * Sends an authenticated JSON request.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @returns The response.
 */
function request(path: string, method: string, body: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * Searches precedents with the test token.
 *
 * @param question - Question.
 * @returns The parsed response.
 */
async function search(question: string): Promise<PrecedentSearchResponse> {
  const response = await request('/api/precedents/search', 'POST', { question })
  expect(response.status).toBe(200)
  return await response.json() as PrecedentSearchResponse
}

/** Two Projects with similar names; only Refero is closed. */
const teamProjects = [
  { id: 'refero', name: 'Refero', tone: 'blue' as const },
  { id: 'refero-next', name: 'Refero Next', tone: 'green' as const },
]

test('finds a closed Project by its lessons and name, and leaves open Projects out', async () => {
  configureFakeProjectClients(true, {
    role: 'manager',
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
  })
  const saved = await request('/api/teams/core-team/projects/refero/retrospective', 'PUT', {
    expectedRevision: 0,
    retrospective: {
      summary: 'Moved the billing screens to the new design system.',
      lessons: [{ kind: 'change', text: 'Freeze the design tokens before migrating screens', evidence: [] }],
      unfinishedWorkItems: [],
      confirmed: true,
    },
  })
  expect(saved.status).toBe(200)

  const byLesson = await search('design tokens の移行')
  expect(byLesson.terms).toContain('design')
  expect(byLesson.precedents).toHaveLength(1)
  expect(byLesson.precedents[0]).toMatchObject({
    teamId: 'core-team',
    projectId: 'refero',
    name: 'Refero',
    href: '/projects/refero/plan?teamId=core-team',
    records: { retrospective: 'confirmed', lessonCount: 1 },
  })
  expect(byLesson.precedents[0]?.matches.map((match) => match.field)).toEqual(expect.arrayContaining(['summary', 'lesson']))
  expect(typeof byLesson.precedents[0]?.records.workItemCount).toBe('number')

  const byName = await search('Refero')
  expect(byName.precedents.map((precedent) => precedent.projectId)).toEqual(['refero'])
  expect(byName.precedents[0]?.matches[0]).toMatchObject({ field: 'name', term: 'refero', text: 'Refero' })
})

test('shows a closed Project without a retrospective as not reviewed at the time', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
  })
  const result = await search('Refero')
  expect(result.precedents[0]?.records).toMatchObject({ retrospective: 'unconfirmed', lessonCount: 0 })
})

test('returns nothing from Projects the caller cannot read', async () => {
  configureFakeProjectClients(false, {
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
  })
  expect((await search('Refero')).precedents).toEqual([])
})

test('rejects a blank question', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  const response = await request('/api/precedents/search', 'POST', { question: '  ' })
  expect(response.status).toBe(400)
})

test('answers 401 to an invalid or expired token', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  for (const code of ['NotAuthorizedException', 'CognitoAccessTokenInvalid']) {
    configureFakeAuthenticatedUser({}, () => {
      throw new CognitoServiceError(400, code, 'Invalid token')
    })
    expect((await request('/api/precedents/search', 'POST', { question: 'Refero' })).status).toBe(401)
  }
})

/** Environment that turns the test session into an Enterprise session. */
const enterpriseEnvironment = {
  COGNITO_CLIENT_ID: 'mukuroji-main-client',
  COGNITO_ENTERPRISE_IDP_NAME: 'EnterpriseOidc',
  COGNITO_SSO_CLIENT_ID: 'mukuroji-sso-client',
  COGNITO_SSO_REDIRECT_URI: 'https://app.example.com/api/auth/sso/callback',
  COGNITO_HOSTED_UI_DOMAIN: 'https://mukuroji.auth.ap-northeast-1.amazoncognito.com',
  ENTERPRISE_SSO_STATE_SECRET: 'test-sso-state-secret-with-at-least-32-characters',
}

/**
 * Grants the demo user `workspace.read` on the Workspace and the given permissions on `refero` only.
 *
 * @param projectPermissions - Permissions of the role on `refero`.
 */
function grantEnterpriseRoles(projectPermissions: EnterprisePermissionId[]) {
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (currentWorkspaceId) => ({
    ...await readSnapshot(currentWorkspaceId),
    customRoles: [
      ['custom:workspace-reader', ['workspace.read']] as const,
      ['custom:refero-reader', projectPermissions] as const,
    ].map(([roleId, permissions]) => ({
      workspaceId,
      roleId,
      name: roleId,
      permissions: [...permissions],
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
    roleAssignments: [
      {
        workspaceId,
        assignmentId: 'workspace-grant',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:workspace-reader',
        scope: { workspaceId, kind: 'workspace' },
        source: 'direct',
      },
      {
        workspaceId,
        assignmentId: 'refero-grant',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:refero-reader',
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' },
        source: 'direct',
      },
    ],
  })
  setTestAppDependencies({ enterpriseIdentity: identity })
}

test('shows an Enterprise reader only the closed Projects granted projects.read', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    const calls = configureFakeProjectClients(true, {
      workspaceRole: 'member',
      projectAccesses: [],
      teamProjects,
      projectLifecycleStates: { 'core-team/refero': 'closed', 'core-team/refero-next': 'closed' },
    })
    const searchAsEnterprise = async () => {
      const response = await app.request('/api/precedents/search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: 'Refero' }),
      })
      expect(response.status).toBe(200)
      return await response.json() as PrecedentSearchResponse
    }
    grantEnterpriseRoles(['projects.read'])
    calls.issueReads.length = 0
    const withoutWorkItems = await searchAsEnterprise()
    // No Project's Work Items may be read, so the Team's Work Items are not read at all.
    expect(calls.issueReads).toEqual([])
    expect(withoutWorkItems.precedents.map((precedent) => precedent.projectId)).toEqual(['refero'])
    // Without work-items.read the Work Items were not compared, which is not the same as none.
    expect(withoutWorkItems.precedents[0]?.records.workItemCount).toBeUndefined()
    expect(withoutWorkItems.incomplete).toBeUndefined()
    // Project-scoped grants are enumerated for the search, so the Project's Work Items are read too.
    grantEnterpriseRoles(['projects.read', 'work-items.read'])
    const withWorkItems = await searchAsEnterprise()
    expect(withWorkItems.incomplete).toBeUndefined()
    expect(withWorkItems.precedents[0]?.records.workItemCount).toBeGreaterThan(0)
    grantEnterpriseRoles(['work-items.read'])
    expect((await searchAsEnterprise()).precedents).toEqual([])
  })
})

test('reads the caller Project ACLs once for a search over several closed Projects', async () => {
  const projects = Array.from({ length: 4 }, (_, index) => ({ id: `closed-${index}`, name: `Closed ${index}`, tone: 'blue' as const }))
  const calls = configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects: projects,
    projectAccesses: projects.map((project) => ({ projectId: project.id, role: 'viewer' as const })),
    projectLifecycleStates: Object.fromEntries(projects.map((project) => [`core-team/${project.id}`, 'closed' as const])),
  })
  calls.accessChecks.length = 0
  const result = await search('Closed')
  expect(result.precedents).toHaveLength(projects.length)
  // Once for the charter checks and once for the Team's Work Item read, not once per Project.
  expect(calls.accessChecks.filter((check) => check.projectId === '*')).toHaveLength(2)
})

test('leaves out a Project reopened after the directory listing was read', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    chartersReadLifecycleStates: { 'core-team/refero': 'active' },
  })
  expect((await search('Refero')).precedents).toEqual([])
})

test('keeps words shaped like Work Item keys as search terms', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects: [{ id: 'iso-audit', name: 'ISO-27001 audit', tone: 'blue' as const }],
    projectAccesses: [{ projectId: 'iso-audit', role: 'viewer' }],
    projectLifecycleStates: { 'core-team/iso-audit': 'closed' },
  })
  const result = await search('ISO-27001')
  expect(result.terms).toEqual(['27001', 'iso'])
  expect(result.precedents.map((precedent) => precedent.projectId)).toEqual(['iso-audit'])
})
