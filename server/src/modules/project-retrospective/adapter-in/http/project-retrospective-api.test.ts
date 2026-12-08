import {
  parseProjectDecisionEntryResponse,
  parseProjectRaidEntryResponse,
  parseProjectRetrospective,
  type EnterprisePermissionId,
  type ProjectRetrospective,
} from '@mukuroji/contracts'
import { afterEach, expect, test } from 'bun:test'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import { CognitoServiceError } from '../../../authentication'
import { InMemoryEnterpriseIdentityClient } from '../../../enterprise-identity/enterprise-identity'

const {
  app,
  configureFakeAuthenticatedUser,
  configureFakeProjectClients,
  createAccessToken,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
  withTestEnvironment,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

/**
 * Finds a Project of the fake Team with one of its Work Items.
 *
 * @returns The Project and a Work Item in it.
 */
async function readProject() {
  const { issues } = await getTestAppDependencies().workItems.teamIssues.getTeamIssues(
    'user#demo@example.com',
    'core-team',
  )
  const inProject = issues.find((issue) => issue.assignedProjectId !== undefined)
  if (!inProject?.assignedProjectId) throw new Error('The fake Team has no Project Work Item.')
  return { projectId: inProject.assignedProjectId, workItem: inProject }
}

/**
 * Sends an authenticated JSON request.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @param idempotencyKey - Idempotency key header, if any.
 * @returns The response.
 */
function request(path: string, method = 'GET', body?: unknown, idempotencyKey?: string) {
  return app.request(path, {
    method,
    headers: {
      Authorization: 'Bearer test-token',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

test('saves a draft, confirms it with titles read from the records, and refuses stale or foreign records', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId, workItem } = await readProject()
  const path = `/api/teams/core-team/projects/${projectId}/retrospective`

  const empty = await request(path)
  expect(empty.status).toBe(200)
  expect(await empty.json()).toEqual({ teamId: 'core-team', projectId, retrospective: null, viewer: { canEdit: true } })

  const createdDecision = parseProjectDecisionEntryResponse(await (await request(`/api/teams/core-team/projects/${projectId}/decision-log/entries`, 'POST', {
    entry: {
      title: 'Ship weekly',
      content: 'Release every Friday.',
      decidedAt: '2026-11-27T01:00:00.000Z',
      status: 'active',
      origin: 'project',
    },
  }, 'decision-1')).json())
  if (!createdDecision) throw new Error('The decision log did not return an entry.')
  const decision = createdDecision.entry

  const retrospective = {
    summary: ' Closed on time. ',
    lessons: [
      { kind: 'keep', text: 'Weekly releases', evidence: [{ kind: 'decision', id: decision.id }] },
      { kind: 'change', text: 'Split the work earlier', evidence: [{ kind: 'work-item', id: workItem.id }] },
    ],
    unfinishedWorkItems: [{ workItemId: workItem.id, disposition: 'left-open' }],
    confirmed: false,
  }
  const draft = await request(path, 'PUT', { expectedRevision: 0, retrospective })
  expect(draft.status).toBe(200)
  const saved = (await readRetrospectiveResponse(draft)).retrospective
  expect(saved).toMatchObject({
    status: 'draft',
    summary: 'Closed on time.',
    revision: 1,
    lessons: [
      { kind: 'keep', evidence: [{ kind: 'decision', id: decision.id, label: 'Ship weekly' }] },
      { kind: 'change', evidence: [{ kind: 'work-item', id: workItem.id, label: workItem.title }] },
    ],
    unfinishedWorkItems: [{ workItemId: workItem.id, disposition: 'left-open', title: workItem.title }],
  })
  expect(saved?.confirmedAt).toBeUndefined()

  const stale = await request(path, 'PUT', { expectedRevision: 0, retrospective })
  expect(stale.status).toBe(409)

  const foreign = await request(path, 'PUT', {
    expectedRevision: 1,
    retrospective: { ...retrospective, unfinishedWorkItems: [{ workItemId: 'wireframe', disposition: 'cancelled' }] },
  })
  expect(foreign.status).toBe(400)

  const unknownDecision = await request(path, 'PUT', {
    expectedRevision: 1,
    retrospective: { ...retrospective, lessons: [{ kind: 'keep', text: 'x', evidence: [{ kind: 'decision', id: 'missing' }] }] },
  })
  expect(unknownDecision.status).toBe(400)

  const movedHere = await request(path, 'PUT', {
    expectedRevision: 1,
    retrospective: {
      ...retrospective,
      unfinishedWorkItems: [{ workItemId: workItem.id, disposition: 'moved', destinationProjectId: projectId }],
    },
  })
  expect(movedHere.status).toBe(400)

  const confirmed = await request(path, 'PUT', { expectedRevision: 1, retrospective: { ...retrospective, confirmed: true } })
  expect(confirmed.status).toBe(200)
  const confirmedBody = (await readRetrospectiveResponse(confirmed)).retrospective
  expect(confirmedBody).toMatchObject({ status: 'confirmed', revision: 2, confirmedBy: { userId: 'demo@example.com' } })
  expect(typeof confirmedBody?.confirmedAt).toBe('string')

  const read = await request(path)
  expect((await readRetrospectiveResponse(read)).retrospective).toEqual(confirmedBody)
  // The precedent search reads every retrospective of the Team (ADR 0130).
  expect(await getTestAppDependencies().workItems.projectRetrospectives.listTeam('user#demo@example.com', 'core-team'))
    .toEqual(confirmedBody ? [confirmedBody] : [])
})

test('lets a viewer read but not save the retrospective', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  const { projectId } = await readProject()
  const path = `/api/teams/core-team/projects/${projectId}/retrospective`

  const read = await request(path)
  expect(read.status).toBe(200)
  expect((await readRetrospectiveResponse(read)).viewer).toEqual({ canEdit: false })

  const save = await request(path, 'PUT', {
    expectedRevision: 0,
    retrospective: { summary: '', lessons: [], unfinishedWorkItems: [], confirmed: true },
  })
  expect(save.status).toBe(403)
})

/** A Team besides the Project's own, whose Project exists in the Workspace but not in that Team. */
const otherTeam = { id: 'other-team', name: 'Other Team', projects: [{ id: 'other-team-project', name: 'Other', tone: 'green' as const }] }

test('refuses a destination outside the Team even for a Workspace administrator', async () => {
  configureFakeProjectClients(true, {
    role: 'manager',
    workspaceRole: 'member',
    systemAdminMemberKeys: ['demo@example.com'],
    additionalTeams: [otherTeam],
  })
  const { projectId, workItem } = await readProject()
  const path = `/api/teams/core-team/projects/${projectId}/retrospective`
  // A missing Project and a Project of another Team are refused alike.
  for (const destinationProjectId of ['no-such-project', 'other-team-project']) {
    const save = await request(path, 'PUT', {
      expectedRevision: 0,
      retrospective: {
        summary: '',
        lessons: [],
        unfinishedWorkItems: [{ workItemId: workItem.id, disposition: 'moved', destinationProjectId }],
        confirmed: false,
      },
    })
    expect(save.status).toBe(400)
  }
})

test('answers 404 to a Workspace administrator reading a Project of another Team', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'admin', additionalTeams: [otherTeam] })
  const { projectId } = await readProject()
  expect((await request(`/api/teams/core-team/projects/${projectId}/retrospective`)).status).toBe(200)
  expect((await request('/api/teams/core-team/projects/no-such-project/retrospective')).status).toBe(404)
  expect((await request('/api/teams/core-team/projects/other-team-project/retrospective')).status).toBe(404)
  // The same Project is found under its own Team, so the 404 above comes from the Team scope.
  expect((await request('/api/teams/other-team/projects/other-team-project/retrospective')).status).toBe(200)
})

test('lets a Workspace administrator move a Work Item to a Project without a role there', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId, workItem } = await readProject()
  const body = {
    expectedRevision: 0,
    retrospective: {
      summary: '',
      lessons: [],
      unfinishedWorkItems: [{ workItemId: workItem.id, disposition: 'moved', destinationProjectId: 'next-phase' }],
      confirmed: false,
    },
  }
  const path = `/api/teams/core-team/projects/${projectId}/retrospective`
  const teamProjects = [{ id: projectId, name: 'Source', tone: 'blue' as const }, { id: 'next-phase', name: 'Next phase', tone: 'green' as const }]

  configureFakeProjectClients(true, { workspaceRole: 'member', projectAccesses: [{ projectId, role: 'manager' }], teamProjects })
  expect((await request(path, 'PUT', body)).status).toBe(400)

  configureFakeProjectClients(true, { workspaceRole: 'admin', projectAccesses: [{ projectId, role: 'manager' }], teamProjects })
  const accepted = await request(path, 'PUT', body)
  expect(accepted.status).toBe(200)
  expect((await readRetrospectiveResponse(accepted)).retrospective?.unfinishedWorkItems[0]?.destinationProjectId)
    .toBe('next-phase')
})

test('answers 401 to an invalid or expired token on read and save', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId } = await readProject()
  const path = `/api/teams/core-team/projects/${projectId}/retrospective`
  for (const code of ['NotAuthorizedException', 'CognitoAccessTokenInvalid']) {
    configureFakeAuthenticatedUser({}, () => {
      throw new CognitoServiceError(400, code, 'Invalid token')
    })
    expect((await request(path)).status).toBe(401)
    expect((await request(path, 'PUT', {
      expectedRevision: 0,
      retrospective: { summary: '', lessons: [], unfinishedWorkItems: [], confirmed: false },
    })).status).toBe(401)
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
 * Grants the demo user one custom Enterprise role on the given Projects of `core-team` only.
 *
 * @param permissions - Permissions of the role.
 * @param projectIds - Projects the role is assigned at.
 */
function grantEnterpriseProjectPermissions(permissions: EnterprisePermissionId[], projectIds: readonly string[] = ['refero']) {
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (currentWorkspaceId) => ({
    ...await readSnapshot(currentWorkspaceId),
    customRoles: [{
      workspaceId,
      roleId: 'custom:closer',
      name: 'Closer',
      permissions,
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    roleAssignments: projectIds.map((projectId) => ({
      workspaceId,
      assignmentId: `${projectId}-grant`,
      principalKind: 'member' as const,
      principalId: 'demo@example.com',
      roleId: 'custom:closer',
      scope: { workspaceId, kind: 'project' as const, targetId: projectId, parentTeamId: 'core-team' },
      source: 'direct' as const,
    })),
  })
  setTestAppDependencies({ enterpriseIdentity: identity })
}

/**
 * Sends a request as an Enterprise session.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @returns The response.
 */
function requestAsEnterprise(path: string, method = 'GET', body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': `enterprise-${method}-${path}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

test('copies a risk log title only for an Enterprise manager who can read the log', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    configureFakeProjectClients(true, {
      workspaceRole: 'member',
      projectAccesses: [],
      teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
    })
    grantEnterpriseProjectPermissions(['projects.read', 'projects.write', 'projects.manage'])
    const created = await requestAsEnterprise('/api/teams/core-team/projects/refero/raid-log/entries', 'POST', {
      entry: { kind: 'issue', title: 'Hidden scope', impact: 3, status: 'open' },
    })
    expect(created.status).toBe(201)
    const createdEntry = parseProjectRaidEntryResponse(await created.json())
    if (!createdEntry) throw new Error('The risk log did not return an entry.')
    const entry = createdEntry.entry
    const body = {
      expectedRevision: 0,
      retrospective: {
        summary: '',
        lessons: [{ kind: 'change', text: 'Scope earlier', evidence: [{ kind: 'raid', id: entry.id }] }],
        unfinishedWorkItems: [],
        confirmed: false,
      },
    }
    const path = '/api/teams/core-team/projects/refero/retrospective'

    grantEnterpriseProjectPermissions(['projects.manage'])
    const refused = await requestAsEnterprise(path, 'PUT', body)
    expect(refused.status).toBe(400)

    grantEnterpriseProjectPermissions(['projects.read', 'projects.manage'])
    const accepted = await requestAsEnterprise(path, 'PUT', body)
    expect(accepted.status).toBe(200)
    expect((await readRetrospectiveResponse(accepted)).retrospective?.lessons[0]?.evidence[0]?.label).toBe('Hidden scope')
  })
})

test('moves an unfinished Work Item for an Enterprise manager who can read the destination', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    configureFakeProjectClients(true, { workspaceRole: 'member', projectAccesses: [] })
    const { projectId, workItem } = await readProject()
    configureFakeProjectClients(true, {
      workspaceRole: 'member',
      projectAccesses: [],
      teamProjects: [{ id: projectId, name: 'Source', tone: 'blue' }, { id: 'next-phase', name: 'Next phase', tone: 'green' }],
    })
    const body = {
      expectedRevision: 0,
      retrospective: {
        summary: '',
        lessons: [],
        unfinishedWorkItems: [{ workItemId: workItem.id, disposition: 'moved', destinationProjectId: 'next-phase' }],
        confirmed: false,
      },
    }
    const path = `/api/teams/core-team/projects/${projectId}/retrospective`
    const role: EnterprisePermissionId[] = ['projects.read', 'projects.manage', 'work-items.read']

    grantEnterpriseProjectPermissions(role, [projectId])
    expect((await requestAsEnterprise(path, 'PUT', body)).status).toBe(400)

    grantEnterpriseProjectPermissions(role, [projectId, 'next-phase'])
    const accepted = await requestAsEnterprise(path, 'PUT', body)
    expect(accepted.status).toBe(200)
    expect((await readRetrospectiveResponse(accepted)).retrospective?.unfinishedWorkItems)
      .toEqual([{ workItemId: workItem.id, disposition: 'moved', destinationProjectId: 'next-phase', title: workItem.title }])
  })
})

test('answers a retried save with the same Idempotency-Key instead of a conflict', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId } = await readProject()
  const path = `/api/teams/core-team/projects/${projectId}/retrospective`
  const body = { expectedRevision: 0, retrospective: { summary: 'Done', lessons: [], unfinishedWorkItems: [], confirmed: false } }

  const first = await request(path, 'PUT', body, 'save-1')
  expect(first.status).toBe(200)
  const retried = await request(path, 'PUT', body, 'save-1')
  expect(retried.status).toBe(200)
  expect(await retried.json()).toEqual(await first.json())

  const reused = await request(path, 'PUT', { ...body, retrospective: { ...body.retrospective, summary: 'Other' } }, 'save-1')
  expect(reused.status).toBe(409)
  expect((await request(path, 'PUT', body, 'save-2')).status).toBe(409)
})

/**
 * Reads a retrospective response body and checks its shape at run time, so a test never trusts
 * a body it did not validate.
 *
 * @param response - Response of a retrospective read or save.
 * @returns The validated retrospective and viewer.
 */
async function readRetrospectiveResponse(response: Response): Promise<{
  retrospective: ProjectRetrospective | null
  viewer: { canEdit: boolean }
}> {
  const body: unknown = await response.json()
  if (!isObject(body) || !isObject(body.viewer) || typeof body.viewer.canEdit !== 'boolean') {
    throw new Error('The response is not a retrospective response.')
  }
  if (body.retrospective === null) return { retrospective: null, viewer: { canEdit: body.viewer.canEdit } }
  const retrospective = parseProjectRetrospective(body.retrospective)
  if (!retrospective) throw new Error('The response holds an invalid retrospective.')
  // Parsing trims text, so the body must already equal its parsed form: a response the API failed
  // to normalize is caught here.
  expect(body.retrospective).toEqual(retrospective)
  return { retrospective, viewer: { canEdit: body.viewer.canEdit } }
}

/**
 * Tells whether a value is a plain object whose fields can be read.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-null object.
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
