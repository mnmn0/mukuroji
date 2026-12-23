import {
  createApiTestHarness,
} from '../../../../api/test-support/api-test-harness'
const {
  app,
  configureFakeProjectClients,
  createCollaborationStub,
  createDocumentFake,
  createFakeWorkItemConfigurationClient,
  createTestWorkItemConfiguration,
  createTeamIssuesFake,
  getTestAppDependencies,
  resetTestApp,
  runWithTestAppDependencies,
  setTestAppDependencies,
} = createApiTestHarness()
import {
  createCanonicalPublicWorkItemService,
} from '../../../../api/api-router'
import { createCanonicalConnectorWorkItemGateway } from '../../../../api/routes/public-api-routes'
import type {
  CollaborationClient,
} from '../../../collaboration/collaboration'
import {
  CollaborationError,
  DynamoDbCollaborationClient,
} from '../../../collaboration/collaboration'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { createHash } from 'node:crypto'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  type CanonicalWorkItem,
  createDefaultDueDateWorkItemSchedule,
  createDefaultUnscheduledWorkItemSchedule,
  DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
  DEFAULT_WORK_ITEM_TYPE,
} from '@mukuroji/contracts'
import { InMemoryPlanningClient } from '../../../planning/planning'
import { ProjectDataError } from '../../../directory/project-data-error'
import { InMemoryEnterpriseIdentityClient } from '../../../enterprise-identity/enterprise-identity'
import {
  createWorkItemAuthorizationChangedError,
  type CreateTeamIssueRequestBody,
} from '../../adapter-out/dynamodb/work-item-client'
import { createInMemoryDeveloperPlatformAdapters } from '../../../developer-platform/adapter-out/in-memory/developer-platform-adapters'
import type { AuthenticatedDeveloperCredential } from '../../../developer-platform/application/ports'
import { InMemoryCollectionsStore } from '../../../collections'
import {
  createWorkspaceSearchDocument,
  DynamoDbWorkspaceSearchClient,
} from '../../../workspace-search/workspace-search'
import { createAuditEvent, createMutationAuditContext } from '../../../audit/audit'
import {
  afterEach,
  expect,
  test,
} from 'bun:test'

afterEach(() => {
  resetTestApp()
})

test('public progress uses canonical comments with current authorization fences and audit identity', async () => {
  configureFakeProjectClients(true, { directoryId: 'workspace-1', workspaceRole: 'owner' })
  const writes: Parameters<CollaborationClient['createComment']>[0][] = []
  setTestAppDependencies({ collaboration: createCollaborationStub({
    async createComment(input) {
      writes.push(input)
      return {
        id: 'progress', rootCommentId: 'progress', authorMemberKey: input.actorMemberKey,
        bodyMarkdown: input.bodyMarkdown, version: 1, mentionMemberKeys: [], reactions: [], acceptedResolutions: [],
        createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
      }
    },
  }) })
  const credential: AuthenticatedDeveloperCredential = {
    kind: 'api-key', workspaceId: 'workspace-1', credentialId: 'progress-key',
    subjectUserId: 'demo@example.com', scopes: ['work-items:read', 'work-items:write'],
  }
  const service = createCanonicalPublicWorkItemService()
  await expect(runWithTestAppDependencies(() => service.addComment(
    credential, 'core-team', 'onboarding-friction', 'Rejected', { requestId: 'scope-request', idempotencyKey: 'scope-key' }, 'another-project',
  ))).rejects.toMatchObject({ status: 403 })
  await expect(runWithTestAppDependencies(() => service.addComment(
    credential, 'core-team', 'onboarding-friction', 'Rejected', { requestId: 'scope-request', idempotencyKey: 'scope-key' }, undefined, 'another-member',
  ))).rejects.toMatchObject({ status: 403 })
  expect(writes).toHaveLength(0)
  await expect(runWithTestAppDependencies(() => service.authorizeComment(
    credential, 'core-team', 'onboarding-friction', 'another-project',
  ))).rejects.toMatchObject({ status: 403 })
  const response = await runWithTestAppDependencies(() => service.addComment(
    credential, 'core-team', 'onboarding-friction', 'Tests passed', { requestId: 'progress-request', idempotencyKey: 'progress-operation' },
    'refero', 'sato@example.com',
  ))
  expect(response).toMatchObject({ id: 'progress', body: 'Tests passed', actorUserId: 'demo@example.com' })
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ workspaceId: 'workspace-1', teamId: 'core-team', issueId: 'onboarding-friction', projectId: 'refero', assigneeMemberKey: 'sato@example.com', mentionMemberKeys: [] })
  expect(writes[0]?.authorizationConditionChecks?.length).toBeGreaterThan(0)
  expect(writes[0]?.auditContext).toMatchObject({ actor: { id: 'demo@example.com' }, source: { kind: 'api', method: 'POST' } })
  configureFakeProjectClients(false, { directoryId: 'workspace-1' })
  await expect(runWithTestAppDependencies(() => service.authorizeComment(credential, 'core-team', 'onboarding-friction'))).rejects.toMatchObject({ status: 403 })
})

test('public comment reads hide deleted bodies, retain continuation, and recheck Project assignment', async () => {
  configureFakeProjectClients(true, { directoryId: 'workspace-1', workspaceRole: 'owner' })
  let moveDuringRead = false
  let moved = false
  const base = getTestAppDependencies().workItems.teamIssues
  const comment = {
    id: 'progress', rootCommentId: 'progress', authorMemberKey: 'demo@example.com', bodyMarkdown: 'Progress',
    version: 1, mentionMemberKeys: [], reactions: [], acceptedResolutions: [],
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  }
  setTestAppDependencies({ teamIssues: createTeamIssuesFake({ ...base,
    async getTeamIssueDetail(...args) {
      const detail = await base.getTeamIssueDetail(...args)
      return moved ? { ...detail, issue: { ...detail.issue, assignedProjectId: undefined } } : detail
    },
  }), collaboration: createCollaborationStub({
    async getThread(input) {
      expect(input).toMatchObject({ includeReplies: true, newestFirst: true, includeScopeState: false, limit: 10 })
      if (moveDuringRead) moved = true
      return {
        comments: [comment, { ...comment, id: 'deleted', bodyMarkdown: 'DO NOT RETURN', deletedAt: comment.updatedAt }],
        nextCursor: 'next-internal-page', presence: [],
        watch: { subscribed: false, explicit: false, automatic: false, reasons: [], watcherCount: 0 },
      }
    },
  }) })
  const credential: AuthenticatedDeveloperCredential = {
    kind: 'api-key', workspaceId: 'workspace-1', credentialId: 'comments-key', subjectUserId: 'demo@example.com', scopes: ['work-items:read'],
  }
  const service = createCanonicalPublicWorkItemService()
  await expect(runWithTestAppDependencies(() => service.listComments(
    credential, 'core-team', 'onboarding-friction', undefined, 10, 'another-project',
  ))).rejects.toMatchObject({ status: 403 })
  const page = await runWithTestAppDependencies(() => service.listComments(credential, 'core-team', 'onboarding-friction', undefined, 10))
  expect(page).toMatchObject({ items: [{ id: 'progress', body: 'Progress' }], hasMore: true, nextContinuation: 'next-internal-page' })
  expect(page.items).toHaveLength(1)
  moveDuringRead = true
  await expect(runWithTestAppDependencies(() => service.listComments(credential, 'core-team', 'onboarding-friction', undefined, 10))).rejects.toMatchObject({ status: 409 })
  await expect(runWithTestAppDependencies(() => service.listComments(
    credential, 'core-team', 'onboarding-friction', undefined, 10, 'refero',
  ))).rejects.toMatchObject({ status: 403 })
  moved = false
  await expect(runWithTestAppDependencies(() => service.listComments(
    credential, 'core-team', 'onboarding-friction', undefined, 10, 'refero',
  ))).rejects.toMatchObject({ status: 403 })
})

/**
 * Adds every current server-only Work Item field to an API test fixture.
 *
 * @param workItem - Canonical fixture returned by the fake persistence port.
 * @returns Fixture carrying causal, intake, archive, and approval internals.
 */
function addInternalWorkItemFields(workItem: CanonicalWorkItem): CanonicalWorkItem {
  return {
    ...workItem,
    workItemTypeId: undefined,
    priorityUpdatedAt: '2026-06-08T01:00:00.000Z',
    dueDateUpdatedAt: '2026-06-08T01:00:00.000Z',
    sourceRequestId: 'request-internal-1',
    archivedAt: '2026-06-08T02:00:00.000Z',
    archivedBy: 'internal-operator@example.com',
    approvalSummary: {
      pendingCount: 1,
      overdueCount: 0,
      approvedCount: 0,
      rejectedCount: 0,
      changesRequestedCount: 0,
      updatedAt: '2026-06-08T02:00:00.000Z',
    },
  }
}

/** Current internal Work Item fields excluded by the closed public schema. */
const internalWorkItemFields = [
  'priorityUpdatedAt',
  'dueDateUpdatedAt',
  'sourceRequestId',
  'archivedAt',
  'archivedBy',
  'approvalSummary',
]

test('loads only canonical team-owned Work Items after team access is confirmed', async () => {
  const calls = configureFakeProjectClients(true, { taskAssigneeUserId: 'sato@example.com' })

  const response = await app.request('/api/teams/core-team/issues', {
    headers: {
      Authorization: 'Bearer test-token',
    },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.teamId).toBe('core-team')
  expect(body.issues).toEqual([
    expect.objectContaining({
      id: 'onboarding-friction',
      teamId: 'core-team',
      assignedProjectId: 'refero',
      title: '初回オンボーディングの離脱要因を減らす',
      assigneeEmail: 'sato@example.com',
    }),
  ])
  expect(calls.issuePageReads).toEqual([
    { directoryId: 'user#demo@example.com', kind: 'team', id: 'core-team', limit: 200 },
  ])
})

test('pages a Team Work Item list with a cursor bound to the Team and filters', async () => {
  const calls = configureFakeProjectClients(true, {
    taskAssigneeUserId: 'sato@example.com',
    teamIssueCount: 5,
    inaccessibleTeamIssueCount: 1,
  })
  const headers = { Authorization: 'Bearer test-token' }

  const firstResponse = await app.request('/api/teams/core-team/issues?limit=2', { headers })
  expect(firstResponse.status).toBe(200)
  const first = await firstResponse.json()
  // The first row is in a Project the caller cannot read, so it is skipped, not returned.
  expect(first.teamId).toBe('core-team')
  expect(first.issues.map((issue: { id: string }) => issue.id)).toEqual([
    'work-item-1',
    'work-item-2',
  ])
  expect(first.issues[0]).toMatchObject({ assigneeEmail: 'sato@example.com' })
  expect(typeof first.nextCursor).toBe('string')
  expect(JSON.stringify(first)).not.toContain('directoryTeamId')

  const secondResponse = await app.request(
    `/api/teams/core-team/issues?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  const second = await secondResponse.json()
  expect(second.issues.map((issue: { id: string }) => issue.id)).toEqual([
    'work-item-3',
    'work-item-4',
  ])
  expect(second.nextCursor).toBeUndefined()
  expect(calls.issuePageReads.map((read) => read.startAfterIssueId)).toEqual([
    undefined,
    'work-item-2',
  ])

  const otherFilter = await app.request(
    `/api/teams/core-team/issues?includeArchived=true&cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  expect(otherFilter.status).toBe(400)
  expect(await otherFilter.json()).toMatchObject({ code: 'InvalidWorkItemPageCursor' })
  const malformed = await app.request('/api/teams/core-team/issues?cursor=not-a-cursor', {
    headers,
  })
  expect(malformed.status).toBe(400)
  expect(await malformed.json()).toMatchObject({ code: 'InvalidWorkItemPageCursor' })
  for (const limit of ['0', '201', 'abc']) {
    const invalidLimit = await app.request(`/api/teams/core-team/issues?limit=${limit}`, {
      headers,
    })
    expect(invalidLimit.status).toBe(400)
    expect(await invalidLimit.json()).toMatchObject({ code: 'InvalidWorkItemPageLimit' })
  }
})

test('never names an unreadable Work Item in a Team page cursor', async () => {
  configureFakeProjectClients(true, { teamIssueCount: 2_002, inaccessibleTeamIssueCount: 2_001 })
  const headers = { Authorization: 'Bearer test-token' }

  const firstResponse = await app.request('/api/teams/core-team/issues?limit=200', { headers })
  expect(firstResponse.status).toBe(200)
  const first = await firstResponse.json()
  // The 2,000-row budget ends on unreadable rows: the page is empty but continues.
  expect(first.issues).toEqual([])
  expect(typeof first.nextCursor).toBe('string')
  const decodedCursor = Buffer.from(first.nextCursor, 'base64url').toString('utf8')
  expect(decodedCursor).not.toContain('work-item-')
  expect(decodedCursor).not.toContain('onboarding-friction')

  const secondResponse = await app.request(
    `/api/teams/core-team/issues?limit=200&cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  const second = await secondResponse.json()
  expect(second.issues.map((issue: { id: string }) => issue.id)).toEqual(['work-item-2001'])
  expect(second.nextCursor).toBeUndefined()
})

test('rejects a Project page cursor issued for another Project', async () => {
  configureFakeProjectClients(true, {
    canonicalProjectIssueIds: ['item-a', 'item-b', 'item-c'],
  })
  const headers = { Authorization: 'Bearer test-token' }

  const firstResponse = await app.request('/api/projects/refero/issues?limit=2', { headers })
  expect(firstResponse.status).toBe(200)
  const first = await firstResponse.json()
  expect(first).toMatchObject({ projectId: 'refero', canReadCustomerImpact: expect.any(Boolean) })
  expect(first.issues.map((issue: { id: string }) => issue.id)).toEqual(['item-a', 'item-b'])
  const secondResponse = await app.request(
    `/api/projects/refero/issues?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  const second = await secondResponse.json()
  expect(second.issues.map((issue: { id: string }) => issue.id)).toEqual(['item-c'])
  expect(second.nextCursor).toBeUndefined()

  const crossTeam = await app.request(
    `/api/teams/core-team/issues?cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  expect(crossTeam.status).toBe(400)
  expect(await crossTeam.json()).toMatchObject({ code: 'InvalidWorkItemPageCursor' })
})

test('reads only the Project Work Items whose schedule touches the requested window', async () => {
  const calendarPolicy = DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY
  configureFakeProjectClients(true, {
    canonicalProjectIssueIds: ['before', 'due-inside', 'range-across', 'unscheduled', 'after'],
    canonicalProjectIssueSchedules: {
      before: createDefaultDueDateWorkItemSchedule('2026-10-31'),
      'due-inside': createDefaultDueDateWorkItemSchedule('2026-11-01'),
      'range-across': {
        calendarPolicy,
        mode: 'date-range',
        startDate: '2026-10-20',
        endDate: '2026-11-03',
        durationDays: 11,
      },
      unscheduled: createDefaultUnscheduledWorkItemSchedule(),
      after: createDefaultDueDateWorkItemSchedule('2026-12-01'),
    },
  })
  const headers = { Authorization: 'Bearer test-token' }
  const window = 'scheduledFrom=2026-11-01&scheduledTo=2026-11-30'

  const firstResponse = await app.request(`/api/projects/refero/issues?limit=1&${window}`, {
    headers,
  })
  expect(firstResponse.status).toBe(200)
  const first = await firstResponse.json()
  expect(first.issues.map((issue: { id: string }) => issue.id)).toEqual(['due-inside'])
  // A dropped out-of-window Work Item never becomes the resume position.
  expect(Buffer.from(first.nextCursor, 'base64url').toString('utf8')).not.toContain('before')
  const secondResponse = await app.request(
    `/api/projects/refero/issues?limit=200&${window}&cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  const second = await secondResponse.json()
  expect(second.issues.map((issue: { id: string }) => issue.id)).toEqual(['range-across'])
  expect(second.nextCursor).toBeUndefined()

  const otherWindow = await app.request(
    `/api/projects/refero/issues?scheduledFrom=2026-11-02&scheduledTo=2026-11-30&cursor=${
      encodeURIComponent(first.nextCursor)
    }`,
    { headers },
  )
  expect(otherWindow.status).toBe(400)
  expect(await otherWindow.json()).toMatchObject({ code: 'InvalidWorkItemPageCursor' })

  // An unfiltered cursor keeps the fingerprint it had before schedule filters existed.
  const unfilteredFirst = await (await app.request('/api/projects/refero/issues?limit=1', {
    headers,
  })).json()
  const unfilteredCursor = JSON.parse(
    Buffer.from(unfilteredFirst.nextCursor, 'base64url').toString('utf8'),
  )
  expect(unfilteredCursor.f).toBe(
    createHash('sha256')
      .update(JSON.stringify(['project', 'refero', false, null]))
      .digest('base64url')
      .slice(0, 16),
  )

  // A filtered cursor cannot continue the unfiltered list.
  const unfiltered = await app.request(
    `/api/projects/refero/issues?limit=200&cursor=${encodeURIComponent(first.nextCursor)}`,
    { headers },
  )
  expect(unfiltered.status).toBe(400)

  const unscheduled = await app.request('/api/projects/refero/issues?limit=200&unscheduled=true', {
    headers,
  })
  expect((await unscheduled.json()).issues.map((issue: { id: string }) => issue.id)).toEqual([
    'unscheduled',
  ])
})

test('rejects malformed schedule windows on Team and Project lists', async () => {
  configureFakeProjectClients(true)
  const headers = { Authorization: 'Bearer test-token' }
  for (const query of [
    'scheduledFrom=2026-11-01',
    'scheduledTo=2026-11-30',
    'scheduledFrom=2026-02-30&scheduledTo=2026-03-01',
    'scheduledFrom=2026-11-30&scheduledTo=2026-11-01',
    'scheduledFrom=2026-01-01&scheduledTo=2027-02-05',
    'scheduledFrom=2026-11-01&scheduledTo=2026-11-30&unscheduled=true',
    'unscheduled=yes',
  ]) {
    for (const path of ['/api/teams/core-team/issues', '/api/projects/refero/issues']) {
      const response = await app.request(`${path}?limit=10&${query}`, { headers })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'InvalidWorkItemScheduleWindow' })
    }
  }
  const widest = await app.request(
    '/api/teams/core-team/issues?limit=10&scheduledFrom=2026-01-01&scheduledTo=2027-02-04',
    { headers },
  )
  expect(widest.status).toBe(200)
})

test('fails a legacy Team list request above the legacy item limit instead of truncating it', async () => {
  configureFakeProjectClients(true, { teamIssueCount: 1_001 })
  const headers = { Authorization: 'Bearer test-token' }

  const legacy = await app.request('/api/teams/core-team/issues', { headers })
  expect(legacy.status).toBe(413)
  expect(await legacy.json()).toMatchObject({ code: 'WorkItemListLimitExceeded' })

  const paged = await app.request('/api/teams/core-team/issues?limit=200', { headers })
  expect(paged.status).toBe(200)
  const page = await paged.json()
  expect(page.issues).toHaveLength(200)
  expect(typeof page.nextCursor).toBe('string')
})

test('loads all accessible canonical Work Items including unassigned items', async () => {
  const calls = configureFakeProjectClients(true, {
    taskAssigneeUserId: 'sato@example.com',
    unassignedIssue: true,
  })

  const response = await app.request('/api/work-items', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.workItems.map((workItem: { id: string }) => workItem.id)).toEqual([
    'onboarding-friction',
  ])
  expect(body.workItems[0]).toMatchObject({
    schemaVersion: 2,
    revision: 1,
    teamId: 'core-team',
    source: 'dynamodb',
    dueDate: '2026-06-18',
    schedule: {
      mode: 'due-date',
      dueDate: '2026-06-18',
    },
  })
  expect(body.workItems[0].assignedProjectId).toBeUndefined()
  expect(calls.issueReads).toEqual([
    { directoryId: 'user#demo@example.com', limit: 500, teamId: 'core-team' },
  ])
  expect(calls.projectIssueReads).toEqual([])
})

test('rejects an oversized Work Item aggregate instead of returning a silent partial response', async () => {
  const calls = configureFakeProjectClients(true, {
    teamIssueCount: 201,
  })

  const response = await app.request('/api/work-items', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(413)
  expect(await response.json()).toEqual({
    code: 'WorkItemListLimitExceeded',
    message:
      'Workspace has more than 200 accessible Work Items. ' +
      'Refine the Workspace before loading the aggregate Work Item list.',
  })
  expect(calls.issueReads).toEqual([
    { directoryId: 'user#demo@example.com', limit: 500, teamId: 'core-team' },
  ])
})

test('stops the legacy unpaged read once it passes the 200-item limit', async () => {
  const calls = configureFakeProjectClients(true, {
    teamIssueCount: 1200,
  })

  const response = await app.request('/api/work-items', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(413)
  expect(calls.issueReads).toEqual([
    { directoryId: 'user#demo@example.com', limit: 500, teamId: 'core-team' },
  ])
})

test('rejects Work Item aggregate Team fan-out beyond the hard cap before item reads', async () => {
  const additionalTeams = Array.from({ length: 100 }, (_, teamIndex) => ({
    id: `team-${teamIndex}`,
    name: `Team ${teamIndex}`,
    projects: Array.from({ length: 6 }, (_, projectIndex) => ({
      id: `project-${teamIndex}-${projectIndex}`,
      name: `Project ${teamIndex}-${projectIndex}`,
      tone: 'blue' as const,
    })),
  }))
  const calls = configureFakeProjectClients(true, {
    additionalTeams,
    directoryId: 'workspace-export',
    projectAccesses: [
      { projectId: 'refero', role: 'manager' },
      ...additionalTeams.flatMap((team) =>
        team.projects.map((project) => ({ projectId: project.id, role: 'manager' as const }))
      ),
    ],
  })

  const response = await app.request('/api/work-items', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(413)
  expect(await response.json()).toMatchObject({ code: 'WorkItemListLimitExceeded' })
  expect(calls.issueReads).toEqual([])
  expect(calls.projectIssueReads).toEqual([])
})

test('allows current system administrators to select an active Webhook Team', async () => {
  const calls = configureFakeProjectClients(false, {
    systemAdminMemberKeys: ['demo@example.com'],
    workspaceRole: 'owner',
  })
  const service = createCanonicalPublicWorkItemService()

  await expect(runWithTestAppDependencies(() =>
    service.authorizeWebhookTeams({
      workspaceId: 'user#demo@example.com',
      userId: 'demo@example.com',
      capabilities: {
        canManageCredentials: true,
        canManageWebhooks: true,
        canManageIntegrations: true,
        canImport: true,
        canExport: true,
      },
    }, ['core-team'])
  )).resolves.toBeUndefined()
  expect(calls.accessChecks).toContainEqual({
    directoryId: 'user#demo@example.com',
    projectId: '*',
  })
  expect(calls.directoryReads).toContainEqual({
    directoryId: 'user#demo@example.com',
    locale: 'ja',
    consistentRead: true,
  })
})

test('lists active Work Item Type creation schemas without exposing formula expressions', async () => {
  configureFakeProjectClients(false, {
    systemAdminMemberKeys: ['demo@example.com'],
    workspaceRole: 'owner',
  })
  const configuration = createTestWorkItemConfiguration('team', 'core-team', 12)
  configuration.customFields = [
    {
      id: 'severity',
      name: 'Severity',
      type: 'select',
      sortOrder: 10,
      required: false,
      options: [{ id: 'high', name: 'High', sortOrder: 0 }],
    },
    {
      id: 'calculated',
      name: 'Calculated',
      type: 'formula',
      sortOrder: 20,
      required: false,
      formulaExpression: '{severity}',
    },
  ]
  configuration.workItemTypes = [
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      id: 'incident',
      name: 'Incident',
      defaultWorkflowId: configuration.workflow.id,
      customFieldIds: ['severity', 'calculated'],
      requiredCustomFieldIds: ['severity'],
      allowedChildTypeIds: ['incident'],
      sortOrder: 10,
    },
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      id: 'archived',
      name: 'Archived',
      status: 'archived',
      defaultWorkflowId: configuration.workflow.id,
      allowedChildTypeIds: ['archived'],
      sortOrder: 20,
    },
  ]
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
    }),
  })
  const service = createCanonicalPublicWorkItemService()
  const credential = {
    kind: 'api-key',
    workspaceId: 'user#demo@example.com',
    credentialId: 'type-catalog-key',
    subjectUserId: 'demo@example.com',
    scopes: ['work-items:read'],
  } satisfies AuthenticatedDeveloperCredential

  const catalog = await runWithTestAppDependencies(() =>
    service.listWorkItemTypes(credential, 'core-team')
  )

  expect(catalog.configurationRevision).toBe(12)
  expect(catalog.workItemTypes.map((type) => type.id)).toEqual(['default', 'incident'])
  expect(catalog.workItemTypes[1]).toMatchObject({
    id: 'incident',
    defaultWorkflowId: 'default-workflow',
    customFields: [
      expect.objectContaining({
        id: 'severity',
        required: true,
        options: [{ id: 'high', name: 'High', sortOrder: 0 }],
      }),
      expect.objectContaining({ id: 'calculated', type: 'formula' }),
    ],
  })
  expect(catalog.workItemTypes[1]?.customFields[1]).not.toHaveProperty('formulaExpression')

  configuration.customFields[0].projectIds = ['refero', 'outside']
  configuration.customFields.push({
    id: 'foreign', name: 'Foreign secret field', type: 'select', required: true, sortOrder: 30,
    projectIds: ['outside'], defaultValue: 'private', options: [{ id: 'private', name: 'Private option', sortOrder: 0 }],
  })
  configuration.workItemTypes[0].customFieldIds.push('foreign')
  const unrestricted = await runWithTestAppDependencies(() => service.listWorkItemTypes(credential, 'core-team'))
  expect(unrestricted.workItemTypes[1]?.customFields.map((field) => field.id)).toContain('foreign')
  const scoped = await runWithTestAppDependencies(() => service.listWorkItemTypes(credential, 'core-team', 'refero'))
  expect(scoped.workItemTypes[1]?.customFields.map((field) => field.id)).toEqual(['severity', 'calculated'])
  expect(scoped.workItemTypes[1]?.customFields[0]).toMatchObject({ required: true, projectIds: ['refero'], options: [{ id: 'high', name: 'High', sortOrder: 0 }] })
  expect(JSON.stringify(scoped)).not.toContain('Foreign secret field')
  expect(JSON.stringify(scoped)).not.toContain('Private option')
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  await expect(runWithTestAppDependencies(() => service.listWorkItemTypes(credential, 'core-team', 'outside'))).rejects.toMatchObject({ status: 403 })
})

test('projects every Public Work Item service result onto the closed response schema', async () => {
  configureFakeProjectClients(true, {
    directoryId: 'workspace-1',
    workspaceRole: 'owner',
  })
  const baseTeamIssues = getTestAppDependencies().workItems.teamIssues
  let preparedUpdateReceipt: unknown
  const platform = createInMemoryDeveloperPlatformAdapters()
  setTestAppDependencies({
    ...platform,
    documents: createDocumentFake({
      async prepareWorkItemDeletionFenceTransactWrite() {
        return {
          transactWriteItem: {
            Put: {
              TableName: 'DocumentsTable',
              Item: { activeBacklinkCount: 0 },
            },
          },
        }
      },
    }),
    transactions: {
      async prepareIdempotencyCompletionTransactWrite(request) {
        preparedUpdateReceipt = structuredClone(request.response)
        return {
          transactWriteItem: {
            Put: {
              TableName: 'DeveloperPlatformTable',
              Item: { entryType: 'idempotency-completion' },
            },
          },
        }
      },
    },
    teamIssues: createTeamIssuesFake({
      ...baseTeamIssues,
      async getPublicWorkItemPage(directoryId, teamId, options) {
        const page = await baseTeamIssues.getPublicWorkItemPage(directoryId, teamId, options)
        return { ...page, issues: page.issues.map(addInternalWorkItemFields) }
      },
      async getTeamIssueDetail(directoryId, teamId, issueId, options) {
        const detail = await baseTeamIssues.getTeamIssueDetail(
          directoryId,
          teamId,
          issueId,
          options,
        )
        return { ...detail, issue: addInternalWorkItemFields(detail.issue) }
      },
      async createTeamIssue(directoryId, teamId, input, actorUserId, auditContext) {
        const response = await baseTeamIssues.createTeamIssue(
          directoryId,
          teamId,
          input,
          actorUserId,
          auditContext,
        )
        return { issue: addInternalWorkItemFields(response.issue) }
      },
      async updateTeamIssue(
        directoryId,
        teamId,
        issueId,
        input,
        actorUserId,
        auditContext,
        idempotency,
      ) {
        const response = await baseTeamIssues.updateTeamIssue(
          directoryId,
          teamId,
          issueId,
          input,
          actorUserId,
          auditContext,
        )
        const issue = addInternalWorkItemFields(response.issue)
        await idempotency?.prepare({ status: 200, body: issue })
        return { issue }
      },
      async deleteTeamIssue(
        directoryId,
        teamId,
        issueId,
        expectedRevision,
        actorUserId,
        auditContext,
        idempotency,
        deletionFences,
        authorizationConditionChecks,
        authorizationSnapshot,
      ) {
        if (baseTeamIssues.deleteTeamIssue === undefined) {
          throw new Error('Expected the Public Work Item delete fake to be configured.')
        }
        const response = await baseTeamIssues.deleteTeamIssue(
          directoryId,
          teamId,
          issueId,
          expectedRevision,
          actorUserId,
          auditContext,
          idempotency,
          deletionFences,
          authorizationConditionChecks,
          authorizationSnapshot,
        )
        return { issue: addInternalWorkItemFields(response.issue) }
      },
    }),
  })
  const service = createCanonicalPublicWorkItemService()
  const credential = {
    kind: 'api-key',
    workspaceId: 'workspace-1',
    credentialId: 'closed-public-work-item-key',
    subjectUserId: 'demo@example.com',
    scopes: ['work-items:read', 'work-items:write', 'work-items:delete'],
  } satisfies AuthenticatedDeveloperCredential
  const mutationContext = {
    requestId: 'closed-public-work-item-request',
    idempotencyKey: 'closed-public-work-item-request',
  }
  const results = await runWithTestAppDependencies(async () => {
    const page = await service.list(credential, { teamId: 'core-team' }, undefined, 10)
    const item = await service.get(credential, 'core-team', 'onboarding-friction')
    const created = await service.create(credential, {
      teamId: 'core-team',
      title: 'Public create projection',
      assigneeUserId: 'sato@example.com',
      assignedProjectId: 'refero',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-18'),
      priority: 'medium',
    }, mutationContext)
    const updated = await service.update(
      credential,
      'core-team',
      'onboarding-friction',
      { expectedRevision: 1, title: 'Public update projection' },
      mutationContext,
      {
        credentialId: credential.credentialId,
        idempotencyKey: mutationContext.idempotencyKey,
        requestFingerprint: 'public-update-fingerprint',
        reservationId: 'public-update-reservation',
      },
    )
    const deleted = await service.delete(
      credential,
      'core-team',
      'onboarding-friction',
      1,
      mutationContext,
    )
    return { page, item, created, updated, deleted }
  })

  const projectedItems = [
    results.page.items[0],
    results.item,
    results.created,
    results.updated,
    results.deleted,
  ]
  for (const item of projectedItems) {
    expect(item).toBeDefined()
    expect(item).toMatchObject({
      dueDate: '2026-06-18',
      workItemTypeId: 'default',
      schedule: {
        mode: 'due-date',
        dueDate: '2026-06-18',
      },
    })
    for (const field of internalWorkItemFields) {
      expect(item).not.toHaveProperty(field)
    }
  }
  expect(preparedUpdateReceipt).toBeDefined()
  if (
    typeof preparedUpdateReceipt !== 'object' ||
    preparedUpdateReceipt === null ||
    !('body' in preparedUpdateReceipt)
  ) {
    throw new Error('Expected a prepared Public Work Item replay receipt.')
  }
  for (const field of internalWorkItemFields) {
    expect(preparedUpdateReceipt.body).not.toHaveProperty(field)
  }
  expect(preparedUpdateReceipt.body).toHaveProperty('schedule', expect.objectContaining({
    mode: 'due-date',
    dueDate: '2026-06-18',
  }))
})

test('rejects Public Work Item deletion while an incident schedule dependency exists', async () => {
  const calls = configureFakeProjectClients(true, { teamIssueCount: 2 })
  const planning = new InMemoryPlanningClient()
  const schedule = createDefaultDueDateWorkItemSchedule('2026-06-18')
  const workItemState = {
    workItems: [
      {
        id: 'onboarding-friction',
        revision: 1,
        teamId: 'core-team',
        title: 'Delete target',
        projectId: 'refero',
        statusCategory: 'started' as const,
        dueDate: '2026-06-18',
        schedule,
      },
      {
        id: 'work-item-1',
        revision: 1,
        teamId: 'core-team',
        title: 'Successor',
        projectId: 'refero',
        statusCategory: 'started' as const,
        dueDate: '2026-06-18',
        schedule,
      },
    ],
  }
  await planning.createWorkItemDependency('user#demo@example.com', {
    id: 'delete-dependency',
    predecessor: { teamId: 'core-team', workItemId: 'onboarding-friction' },
    successor: { teamId: 'core-team', workItemId: 'work-item-1' },
    type: 'finish-to-finish',
    lagDays: 0,
    expectedRevision: 0,
  }, workItemState)
  setTestAppDependencies({ planning })
  const service = createCanonicalPublicWorkItemService()

  await expect(runWithTestAppDependencies(() => service.delete(
    {
      kind: 'api-key',
      workspaceId: 'user#demo@example.com',
      credentialId: 'delete-key',
      subjectUserId: 'demo@example.com',
      scopes: ['work-items:delete'],
    },
    'core-team',
    'onboarding-friction',
    1,
    { requestId: 'delete-dependent', idempotencyKey: 'delete-dependent' },
  ))).rejects.toMatchObject({
    code: 'PlanningWorkItemDependencyInUse',
    status: 409,
  })
  expect(calls.issueDeletes).toEqual([])
})

test('refuses calendar dates longer than the planning horizon without writing them', async () => {
  const calls = configureFakeProjectClients(true, {
    teamIssueCount: 2,
    detailSchedule: createDefaultUnscheduledWorkItemSchedule(),
  })
  setTestAppDependencies(createInMemoryDeveloperPlatformAdapters())
  const gateway = createCanonicalConnectorWorkItemGateway()
  const workspaceId = 'user#demo@example.com'
  const refused = await runWithTestAppDependencies(async () => {
    const current = await gateway.get(workspaceId, 'core-team', 'onboarding-friction')
    return gateway.applyExternal({
      workspaceId,
      teamId: 'core-team',
      workItemId: 'onboarding-friction',
      actorUserId: 'demo@example.com',
      expectedRevision: current.revision,
      // An event over the planning horizon is dates the Work Item cannot take, not a failure.
      patch: { schedule: { startDate: '2026-06-18', endDate: '2200-06-18' } },
      operationId: 'calendar-move-over-horizon',
    })
  })

  expect(refused).toMatchObject({ kind: 'rejected', reason: 'calendar-dates-invalid' })
  expect(calls.issueUpdates).toEqual([])
})

test('refuses calendar dates for a Work Item with schedule dependencies without writing them', async () => {
  const calls = configureFakeProjectClients(true, { teamIssueCount: 2 })
  const planning = new InMemoryPlanningClient()
  const schedule = createDefaultDueDateWorkItemSchedule('2026-06-18')
  const workItemState = {
    workItems: [
      {
        id: 'onboarding-friction',
        revision: 1,
        teamId: 'core-team',
        title: 'Predecessor',
        projectId: 'refero',
        statusCategory: 'started' as const,
        dueDate: '2026-06-18',
        schedule,
      },
      {
        id: 'work-item-1',
        revision: 1,
        teamId: 'core-team',
        title: 'Successor',
        projectId: 'refero',
        statusCategory: 'started' as const,
        dueDate: '2026-06-18',
        schedule,
      },
    ],
  }
  setTestAppDependencies({ ...createInMemoryDeveloperPlatformAdapters(), planning })
  const gateway = createCanonicalConnectorWorkItemGateway()
  const workspaceId = 'user#demo@example.com'
  const move = async (operationId: string) => {
    const current = await gateway.get(workspaceId, 'core-team', 'onboarding-friction')
    return gateway.applyExternal({
      workspaceId,
      teamId: 'core-team',
      workItemId: 'onboarding-friction',
      actorUserId: 'demo@example.com',
      expectedRevision: current.revision,
      patch: { schedule: { startDate: '2026-06-25', endDate: '2026-06-25' } },
      operationId,
    })
  }
  const applied = await runWithTestAppDependencies(() => move('calendar-move-without-dependency'))

  expect(applied).toMatchObject({ kind: 'applied' })
  expect(calls.issueUpdates).toHaveLength(1)

  await planning.createWorkItemDependency('user#demo@example.com', {
    id: 'calendar-dependency',
    predecessor: { teamId: 'core-team', workItemId: 'onboarding-friction' },
    successor: { teamId: 'core-team', workItemId: 'work-item-1' },
    type: 'finish-to-finish',
    lagDays: 0,
    expectedRevision: 0,
  }, workItemState)
  const refused = await runWithTestAppDependencies(() => move('calendar-move-with-dependency'))

  expect(refused).toMatchObject({ kind: 'rejected', reason: 'schedule-dependency' })
  expect(calls.issueUpdates).toHaveLength(1)
})

/** API key that can delete Work Items in the deletion test Workspace. */
const deletionCredential = {
  kind: 'api-key',
  workspaceId: 'workspace-1',
  credentialId: 'delete-key',
  subjectUserId: 'demo@example.com',
  scopes: ['work-items:delete'],
} satisfies AuthenticatedDeveloperCredential

/**
 * Configures the fakes a Public Work Item deletion reaches before its clean-up runs.
 *
 * @param options - Fake Team Work Item options, such as the delete hook.
 * @returns The fake call log.
 */
function configurePublicWorkItemDeletion(
  options: Parameters<typeof configureFakeProjectClients>[1] = {},
) {
  const calls = configureFakeProjectClients(true, {
    directoryId: 'workspace-1',
    workspaceRole: 'owner',
    teamIssueCount: 2,
    ...options,
  })
  setTestAppDependencies({
    ...createInMemoryDeveloperPlatformAdapters(),
    documents: createDocumentFake({
      async prepareWorkItemDeletionFenceTransactWrite() {
        return {
          transactWriteItem: {
            Put: { TableName: 'DocumentsTable', Item: { activeBacklinkCount: 0 } },
          },
        }
      },
    }),
  })
  return calls
}

test('refuses a Public Work Item deletion while the Work Item has children', async () => {
  const calls = configurePublicWorkItemDeletion()
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async prepareWorkItemDeletionRelationCleanup() {
        return { childWorkItemIds: ['work-item-1'], transactItems: [] }
      },
    }),
  })
  const service = createCanonicalPublicWorkItemService()

  await expect(runWithTestAppDependencies(() => service.delete(
    deletionCredential,
    'core-team',
    'onboarding-friction',
    1,
    { requestId: 'delete-parent', idempotencyKey: 'delete-parent' },
  ))).rejects.toMatchObject({ status: 409, code: 'conflict' })
  expect(calls.issueDeletes).toEqual([])
})

test('commits the relation and Collection clean-up with the Public Work Item deletion', async () => {
  const relationWrite = { Delete: { TableName: 'ConfigurationTable', Key: { recordKey: 'relation' } } }
  const collectionWrite = { Put: { TableName: 'PlanningTable', Item: { recordKey: 'COLLECTION#c-1' } } }
  const cleanupRequests: string[] = []
  const deletionFenceKinds: string[] = []
  const calls = configurePublicWorkItemDeletion({
    issueDeleteHook({ deletionFences }) {
      deletionFenceKinds.push(...deletionFences.map((fence) => fence.kind))
      expect(deletionFences.map((fence) => fence.transactWriteItem))
        .toEqual(expect.arrayContaining([relationWrite, collectionWrite]))
    },
  })
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async prepareWorkItemDeletionRelationCleanup(workspaceId, teamId, workItemId, audit) {
        cleanupRequests.push(`relations:${workspaceId}:${teamId}:${workItemId}`)
        // The other endpoints record the removed relations under the delete's audit context.
        expect(audit?.context.workspaceId).toBe(workspaceId)
        expect(audit?.createDeepLink('peer')).toBe('/teams/core-team/issues?issueId=peer')
        // Slots 0 and 1 belong to the delete event and a released Agent Run.
        expect(audit?.firstSequence).toBe(2)
        return { childWorkItemIds: [], transactItems: [relationWrite] }
      },
    }),
    collections: Object.assign(new InMemoryCollectionsStore(), {
      async prepareWorkItemReferenceCleanup(workspaceId: string, teamId: string, issueId: string) {
        cleanupRequests.push(`collections:${workspaceId}:${teamId}:${issueId}`)
        return [collectionWrite]
      },
    }),
  })
  const service = createCanonicalPublicWorkItemService()

  await runWithTestAppDependencies(() => service.delete(
    deletionCredential,
    'core-team',
    'onboarding-friction',
    1,
    { requestId: 'delete-clean', idempotencyKey: 'delete-clean' },
  ))

  expect(cleanupRequests.sort()).toEqual([
    'collections:workspace-1:core-team:onboarding-friction',
    'relations:workspace-1:core-team:onboarding-friction',
  ])
  expect(deletionFenceKinds).toEqual(expect.arrayContaining(['relations', 'collections']))
  expect(calls.issueDeletes.map((deletion) => deletion.issueId)).toEqual(['onboarding-friction'])
})

test('refuses a Public Work Item deletion whose clean-up does not fit one transaction', async () => {
  const calls = configurePublicWorkItemDeletion()
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async prepareWorkItemDeletionRelationCleanup() {
        return {
          childWorkItemIds: [],
          transactItems: Array.from({ length: 81 }, (_, index) => ({
            Delete: { TableName: 'ConfigurationTable', Key: { recordKey: `relation-${index}` } },
          })),
        }
      },
    }),
  })
  const service = createCanonicalPublicWorkItemService()

  await expect(runWithTestAppDependencies(() => service.delete(
    deletionCredential,
    'core-team',
    'onboarding-friction',
    1,
    { requestId: 'delete-large', idempotencyKey: 'delete-large' },
  ))).rejects.toMatchObject({ status: 409, code: 'conflict' })
  expect(calls.issueDeletes).toEqual([])
})

test('rejects Public Work Item deletion when a dependency is created after its precheck', async () => {
  const planning = new InMemoryPlanningClient()
  const schedule = createDefaultDueDateWorkItemSchedule('2026-06-18')
  const workItemState = {
    workItems: [
      {
        id: 'onboarding-friction',
        revision: 1,
        teamId: 'core-team',
        title: 'Delete target',
        projectId: 'refero',
        statusCategory: 'started' as const,
        dueDate: '2026-06-18',
        schedule,
      },
      {
        id: 'work-item-1',
        revision: 1,
        teamId: 'core-team',
        title: 'Successor',
        projectId: 'refero',
        statusCategory: 'started' as const,
        dueDate: '2026-06-18',
        schedule,
      },
    ],
  }
  const calls = configureFakeProjectClients(true, {
    directoryId: 'workspace-1',
    teamIssueCount: 2,
    async issueDeleteHook({ authorizationSnapshot }) {
      expect(authorizationSnapshot?.planningRevision).toBe(0)
      await planning.createWorkItemDependency('workspace-1', {
        id: 'delete-race-dependency',
        predecessor: { teamId: 'core-team', workItemId: 'onboarding-friction' },
        successor: { teamId: 'core-team', workItemId: 'work-item-1' },
        type: 'finish-to-finish',
        lagDays: 0,
        expectedRevision: 0,
      }, workItemState)
      throw createWorkItemAuthorizationChangedError()
    },
  })
  const platform = createInMemoryDeveloperPlatformAdapters()
  setTestAppDependencies({
    ...platform,
    documents: createDocumentFake({
      async prepareWorkItemDeletionFenceTransactWrite() {
        return {
          transactWriteItem: {
            Put: {
              TableName: 'DocumentsTable',
              Item: { activeBacklinkCount: 0 },
            },
          },
        }
      },
    }),
    planning,
  })
  const service = createCanonicalPublicWorkItemService()

  await expect(runWithTestAppDependencies(() => service.delete(
    {
      kind: 'api-key',
      workspaceId: 'workspace-1',
      credentialId: 'delete-race-key',
      subjectUserId: 'demo@example.com',
      scopes: ['work-items:delete'],
    },
    'core-team',
    'onboarding-friction',
    1,
    { requestId: 'delete-race', idempotencyKey: 'delete-race' },
  ))).rejects.toMatchObject({
    code: 'WorkItemAuthorizationChanged',
    status: 409,
  })
  expect(calls.issueDeletes).toEqual([])
})

test('pages all accessible Work Items beyond aggregate Team and item hard caps', async () => {
  const additionalTeams = Array.from({ length: 20 }, (_, teamIndex) => ({
    id: `export-team-${teamIndex}`,
    name: `Export Team ${teamIndex}`,
    projects: [{
      id: `export-project-${teamIndex}`,
      name: `Export Project ${teamIndex}`,
      tone: 'blue' as const,
    }],
  }))
  const calls = configureFakeProjectClients(true, {
    additionalTeams,
    projectAccesses: [
      { projectId: 'refero', role: 'manager' },
      ...additionalTeams.flatMap((team) =>
        team.projects.map((project) => ({
          projectId: project.id,
          role: 'manager' as const,
        }))
      ),
    ],
    teamIssueCount: 11,
    unassignedIssue: true,
  })
  setTestAppDependencies({
    rateLimits: {
      async consumeRateLimit() {
        return {
          allowed: true,
          limit: 120,
          remaining: 119,
          resetAt: '2026-07-18T00:01:00.000Z',
        }
      },
    },
  })

  const workItems: Array<{ id: string; teamId: string }> = []
  let cursor: string | undefined
  let pageCount = 0
  do {
    const query = new URLSearchParams({ format: 'json', limit: '50' })
    if (cursor) query.set('cursor', cursor)
    const response = await app.request(`/api/developer/exports?${query}`, {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as {
      items: Array<{ id: string; teamId: string }>
      hasMore: boolean
      nextCursor?: string
    }
    workItems.push(...body.items)
    cursor = body.nextCursor
    expect(body.hasMore).toBe(cursor !== undefined)
    pageCount += 1
  } while (cursor)

  expect(workItems).toHaveLength(231)
  expect(new Set(workItems.map((workItem) => workItem.teamId))).toHaveLength(21)
  expect(pageCount).toBe(21)
  expect(calls.publicIssuePageReads).toHaveLength(21)
  expect(calls.publicIssuePageReads.every((read) => read.limit === 50)).toBe(true)
  expect(calls.issueReads).toEqual([])
})

test('narrows the developer export to one Team, Project, and status', async () => {
  const calls = configureFakeProjectClients(true, {
    additionalTeams: [{
      id: 'other-team',
      name: 'Other Team',
      projects: [
        { id: 'other-project', name: 'Other Project', tone: 'blue' as const },
        { id: 'secret-project', name: 'Secret Project', tone: 'blue' as const },
      ],
    }],
    projectAccesses: [
      { projectId: 'refero', role: 'manager' },
      { projectId: 'other-project', role: 'manager' },
    ],
  })
  setTestAppDependencies({
    rateLimits: {
      async consumeRateLimit() {
        return { allowed: true, limit: 120, remaining: 119, resetAt: '2026-07-18T00:01:00.000Z' }
      },
    },
  })

  const response = await app.request(
    '/api/developer/work-item-exports?format=csv&teamId=other-team&assignedProjectId=other-project&workflowStatusId=todo',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(200)
  expect(calls.publicIssuePageReads.map(({ teamId, assignedProjectId, workflowStatusId }) => ({
    teamId,
    assignedProjectId,
    workflowStatusId,
  }))).toEqual([{ teamId: 'other-team', assignedProjectId: 'other-project', workflowStatusId: 'todo' }])

  // A Team the caller cannot view gives an empty export instead of revealing whether it exists.
  calls.publicIssuePageReads.length = 0
  const hidden = await app.request('/api/developer/exports?teamId=unknown-team', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(hidden.status).toBe(200)
  expect(await hidden.json()).toEqual({ items: [], hasMore: false })
  expect(calls.publicIssuePageReads).toEqual([])

  // A Project the caller cannot view, in a Team they can, also gives an empty export.
  const hiddenProject = await app.request('/api/developer/exports?assignedProjectId=secret-project', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(hiddenProject.status).toBe(200)
  expect(await hiddenProject.json()).toEqual({ items: [], hasMore: false })
  expect(calls.publicIssuePageReads).toEqual([])

  const invalid = await app.request('/api/developer/exports?teamId=bad%24team', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(invalid.status).toBe(400)
})

test('keeps contributors and acceptance criteria only in the structured developer export', async () => {
  configureFakeProjectClients(true, {
    issueContributorAssignments: [{
      assignmentId: 'a'.repeat(32),
      memberUserId: 'suzuki@example.com',
      jobRoleId: 'designer',
      status: 'planned',
    }],
    detailAcceptanceCriteria: [{ id: 'b'.repeat(32), text: 'Tests pass', satisfied: false }],
  })
  setTestAppDependencies({
    rateLimits: {
      async consumeRateLimit() {
        return { allowed: true, limit: 120, remaining: 119, resetAt: '2026-07-18T00:01:00.000Z' }
      },
    },
  })

  /** Reads one export page of the endpoint. */
  const readItems = async (path: string) => {
    const response = await app.request(`${path}?format=json&limit=50`, {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    const body: { items: Record<string, unknown>[] } = await response.json()
    expect(body.items.length).toBeGreaterThan(0)
    return body.items
  }

  // The structured export goes to Workspace administrators, who can view these Work Items, and a
  // re-import reads both lists back.
  const structured = await readItems('/api/developer/work-item-exports')
  expect(structured.some((item) => 'contributorAssignments' in item)).toBe(true)
  expect(structured.some((item) => 'acceptanceCriteria' in item)).toBe(true)
  expect(structured.some((item) => 'remainingEffortMinutes' in item || 'progressPercent' in item)).toBe(false)
  // The original export keeps its closed Work Item schema.
  const original = await readItems('/api/developer/exports')
  expect(original.some((item) => 'contributorAssignments' in item || 'acceptanceCriteria' in item)).toBe(false)
  expect(original.some((item) => 'remainingEffortMinutes' in item || 'progressPercent' in item)).toBe(false)
})

test('filters canonical Work Items for authorization before enforcing the response limit', async () => {
  const calls = configureFakeProjectClients(true, {
    inaccessibleTeamIssueCount: 200,
    teamIssueCount: 201,
  })

  const response = await app.request('/api/work-items', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.workItems.map((workItem: { id: string }) => workItem.id)).toEqual([
    'work-item-200',
  ])
  expect(calls.issueReads).toEqual([
    { directoryId: 'user#demo@example.com', limit: 500, teamId: 'core-team' },
  ])
})

test('reads every page of a Team partition larger than one aggregate read', async () => {
  const calls = configureFakeProjectClients(true, {
    inaccessibleTeamIssueCount: 1100,
    teamIssueCount: 1150,
  })

  const response = await app.request('/api/work-items', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.workItems).toHaveLength(50)
  expect(body.workItems[0].id).toBe('work-item-1100')
  expect(calls.issueReads).toEqual([
    { directoryId: 'user#demo@example.com', limit: 500, teamId: 'core-team' },
    {
      directoryId: 'user#demo@example.com',
      limit: 500,
      startAfterIssueId: 'work-item-499',
      teamId: 'core-team',
    },
    {
      directoryId: 'user#demo@example.com',
      limit: 500,
      startAfterIssueId: 'work-item-999',
      teamId: 'core-team',
    },
  ])
  expect(calls.projectIssueReads).toEqual([])
})

test('pages accessible Work Items with a cursor instead of failing past the legacy limit', async () => {
  configureFakeProjectClients(true, {
    inaccessibleTeamIssueCount: 10,
    teamIssueCount: 260,
  })

  const readPage = async (cursor?: string) => {
    const search = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) })
    const response = await app.request(`/api/work-items?${search.toString()}`, {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    return await response.json() as { workItems: Array<{ id: string }>; nextCursor?: string }
  }

  const first = await readPage()
  expect(first.workItems).toHaveLength(100)
  expect(first.workItems[0]?.id).toBe('work-item-10')
  expect(first.nextCursor).toEqual(expect.any(String))
  const second = await readPage(first.nextCursor)
  expect(second.workItems).toHaveLength(100)
  expect(second.workItems[0]?.id).toBe('work-item-110')
  const third = await readPage(second.nextCursor)
  expect(third.workItems.map((workItem) => workItem.id)).toEqual(
    Array.from({ length: 50 }, (_, index) => `work-item-${210 + index}`),
  )
  expect(third.nextCursor).toBeUndefined()
})

test('counts archived rows against the Work Item page scan budget', async () => {
  const calls = configureFakeProjectClients(true, {
    archivedTeamIssueCount: 2600,
    teamIssueCount: 2700,
  })

  const first = await app.request('/api/work-items?limit=100', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(first.status).toBe(200)
  const firstPage = await first.json() as { workItems: unknown[]; nextCursor?: string }
  expect(firstPage.workItems).toEqual([])
  expect(firstPage.nextCursor).toEqual(expect.any(String))
  expect(calls.issueReads.map((read) => read.startAfterIssueId)).toEqual([
    undefined,
    'work-item-499',
    'work-item-999',
    'work-item-1499',
  ])

  const second = await app.request(
    `/api/work-items?limit=100&cursor=${encodeURIComponent(firstPage.nextCursor ?? '')}`,
    { headers: { Authorization: 'Bearer test-token' } },
  )
  expect(second.status).toBe(200)
  const secondPage = await second.json() as { workItems: Array<{ id: string }>; nextCursor?: string }
  expect(secondPage.workItems.map((workItem) => workItem.id)).toEqual(
    Array.from({ length: 100 }, (_, index) => `work-item-${2600 + index}`),
  )
  expect(secondPage.nextCursor).toBeUndefined()
})

test('rejects a Work Item page cursor reused with different filters', async () => {
  configureFakeProjectClients(true, { teamIssueCount: 5 })

  const first = await app.request('/api/work-items?limit=2', {
    headers: { Authorization: 'Bearer test-token' },
  })
  const { nextCursor } = await first.json() as { nextCursor: string }
  const reused = await app.request(
    `/api/work-items?limit=2&open=true&cursor=${encodeURIComponent(nextCursor)}`,
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(reused.status).toBe(400)
  expect(await reused.json()).toMatchObject({ code: 'InvalidWorkItemPageCursor' })
})

test('rejects unsupported Work Item list filters', async () => {
  configureFakeProjectClients(true)

  for (const query of ['involvement=team', 'statusCategory=done', 'open=yes', 'limit=201', 'limit=0']) {
    const response = await app.request(`/api/work-items?${query}`, {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(400)
  }
})

test('narrows Work Items to the caller as owner or contributor', async () => {
  configureFakeProjectClients(true, {
    teamIssueCount: 3,
    issueContributorAssignments: [{
      assignmentId: 'assignment-1',
      memberUserId: 'Demo@Example.com',
      status: 'in-progress',
    }],
  })

  const response = await app.request('/api/work-items?involvement=mine&limit=50', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.workItems.map((workItem: { id: string }) => workItem.id)).toEqual([
    'onboarding-friction',
  ])
  expect(body.nextCursor).toBeUndefined()
})

test('narrows Work Items to a named member as owner or contributor for a handover', async () => {
  configureFakeProjectClients(true, {
    teamIssueCount: 3,
    issueContributorAssignments: [{
      assignmentId: 'assignment-1',
      memberUserId: 'leaver@example.com',
      status: 'planned',
    }],
  })

  const response = await app.request('/api/work-items?member=Leaver@Example.com&limit=50', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.workItems.map((workItem: { id: string }) => workItem.id)).toEqual(['onboarding-friction'])

  const combined = await app.request('/api/work-items?member=leaver@example.com&involvement=mine&limit=50', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(combined.status).toBe(400)
})

test('summarizes accessible Work Items per Team and Project', async () => {
  const calls = configureFakeProjectClients(true, {
    inaccessibleTeamIssueCount: 1,
    teamIssueCount: 4,
  })

  const response = await app.request('/api/work-items/summary', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.totals).toEqual({ total: 3, open: 3, completed: 0 })
  expect(body.buckets).toEqual([{
    teamId: 'core-team',
    projectId: 'refero',
    total: 3,
    open: 3,
    completed: 0,
    highPriorityOpen: 3,
    overdueOpen: 3,
    attentionOpen: 3,
    inReview: 0,
    assignees: [{ id: 'sato@example.com', label: expect.any(String) }],
  }])
  expect(calls.issueReads).toEqual([
    { directoryId: 'user#demo@example.com', limit: 500, teamId: 'core-team' },
  ])
})

test('labels Work Item assignees with the name on their Workspace member row', async () => {
  configureFakeProjectClients(true, {
    teamIssueCount: 4,
    workspaceMemberNames: { 'sato@example.com': '佐藤 改名' },
  })

  const summary = await app.request('/api/work-items/summary', {
    headers: { Authorization: 'Bearer test-token' },
  })
  const list = await app.request('/api/work-items?limit=50', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(summary.status).toBe(200)
  expect((await summary.json()).buckets[0].assignees).toEqual([{ id: 'sato@example.com', label: '佐藤 改名' }])
  expect(list.status).toBe(200)
  const assigned = (await list.json()).workItems
    .filter((workItem: { assigneeUserId?: string }) => workItem.assigneeUserId === 'sato@example.com')
  expect(assigned.length).toBeGreaterThan(0)
  expect(assigned.every((workItem: { assigneeName?: string }) => workItem.assigneeName === '佐藤 改名')).toBe(true)
})

test('lists assignee candidates with the name on their Workspace member row', async () => {
  configureFakeProjectClients(true, {
    workspaceMemberNames: { 'sato@example.com': '佐藤 改名' },
  })

  const response = await app.request('/api/projects/refero/users', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const users: Array<{ id: string; name?: string }> = (await response.json()).users
  expect(users.find((user) => user.id === 'sato@example.com')?.name).toBe('佐藤 改名')
})

test('falls back to the assignee email when the Workspace member cleared the name', async () => {
  configureFakeProjectClients(true, {
    teamIssueCount: 4,
    workspaceMemberNames: { 'sato@example.com': null },
  })

  const summary = await app.request('/api/work-items/summary', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(summary.status).toBe(200)
  expect((await summary.json()).buckets[0].assignees).toEqual([
    { id: 'sato@example.com', label: 'sato@example.com' },
  ])
})

test('answers with the Work Items and shows assignees by email when the member names cannot be read', async () => {
  configureFakeProjectClients(true, {
    teamIssueCount: 4,
    workspaceMemberNames: { 'sato@example.com': '佐藤 改名' },
    workspaceMemberListFails: true,
  })

  const list = await app.request('/api/work-items?limit=50', {
    headers: { Authorization: 'Bearer test-token' },
  })

  // Create and update responses read names after saving, so a failed read must not fail them.
  expect(list.status).toBe(200)
  const assigned = (await list.json()).workItems
    .filter((workItem: { assigneeUserId?: string }) => workItem.assigneeUserId === 'sato@example.com')
  expect(assigned.length).toBeGreaterThan(0)
  expect(assigned.every((workItem: { assigneeName?: string; assigneeEmail?: string }) =>
    workItem.assigneeName === undefined && workItem.assigneeEmail === 'sato@example.com')).toBe(true)
})

test('creates a team-owned issue after team access is confirmed', async () => {
  const calls = configureFakeProjectClients(true)

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: '新規 Issue',
      description: 'Issue の説明',
      assignedProjectId: 'refero',
      assigneeUserId: 'sato@example.com',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      priority: 'medium',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(201)
  expect(await response.json()).toEqual({
    issue: {
      schemaVersion: 2,
      revision: 1,
      id: 'new-issue',
      teamId: 'core-team',
      assignedProjectId: 'refero',
      title: '新規 Issue',
      description: 'Issue の説明',
      assigneeUserId: 'sato@example.com',
      creatorMemberKey: 'demo@example.com',
      assigneeEmail: 'sato@example.com',
      assigneeName: '佐藤 花子',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      relationIds: [],
      dueDate: '2026-06-20',
      schedule: {
        mode: 'due-date',
        dueDate: '2026-06-20',
        calendarPolicy: {
          timeZone: 'Asia/Tokyo',
          workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
          holidays: [],
        },
      },
      priority: 'medium',
      createdAt: '2026-06-08T00:00:00.000Z',
      updatedAt: '2026-06-08T00:00:00.000Z',
      source: 'dynamodb',
    },
  })
  expect(calls.issueCreates).toEqual([
    {
      actorUserId: 'demo@example.com',
      assignedProjectId: 'refero',
      directoryId: 'user#demo@example.com',
      statusCategory: 'unstarted',
      teamId: 'core-team',
      title: '新規 Issue',
      workflowStatusId: 'todo',
    },
  ])
})

test('rejects a direct dueDate field even when create also includes a schedule', async () => {
  const calls = configureFakeProjectClients(true)
  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      dueDate: '2026-06-20',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Invalid direct deadline',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    code: 'InvalidWorkItemSchedule',
    message: 'dueDate is derived from schedule and cannot be written directly.',
  })
  expect(calls.issueCreates).toEqual([])
})

test('rejects internal adapter fields at the Work Item create boundary', async () => {
  const calls = configureFakeProjectClients(true)
  const internalFields: ReadonlyArray<readonly [string, unknown]> = [
    ['agentRunTransactItems', []],
    ['authorizationConditionChecks', []],
    ['authorizationSnapshot', { planningRevision: 0 }],
    ['configurationConditionChecks', []],
    ['idempotencyResourceId', 'caller-selected-id'],
    ['idempotentIssueId', `api-${'a'.repeat(48)}`],
    ['idempotentRequestDigest', 'b'.repeat(64)],
    ['newWorkItemProjectConditionCheck', { ConditionCheck: {} }],
    ['statusCategory', 'completed'],
    ['workflowSchemaVersion', 99],
  ]

  for (const [field, value] of internalFields) {
    const response = await app.request('/api/teams/core-team/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        assigneeUserId: 'sato@example.com',
        priority: 'medium',
        schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
        title: 'Internal field injection',
        workflowStatusId: 'todo',
        [field]: value,
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining('internal fields'),
    })
  }
  expect(calls.issueCreates).toEqual([])
})

test('applies public create fields while unknown body keys never reach the adapter', async () => {
  const adapterInputKeys: string[][] = []
  const calls = configureFakeProjectClients(true, {
    issueCreateHook(input) {
      adapterInputKeys.push(Object.keys(input))
    },
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Whitelisted create',
      workflowStatusId: 'todo',
      unknownAdapterInput: 'dropped',
    }),
  })

  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ issue: { title: 'Whitelisted create' } })
  expect(calls.issueCreates).toHaveLength(1)
  expect(adapterInputKeys).toHaveLength(1)
  expect(adapterInputKeys[0]).toContain('title')
  expect(adapterInputKeys[0]).not.toContain('unknownAdapterInput')
})

test('gives a create with an Idempotency-Key a Work Item ID that a retry with the same key reuses', async () => {
  const inputs: Record<string, unknown>[] = []
  configureFakeProjectClients(true, {
    issueCreateHook(input) {
      inputs.push({ ...input })
    },
  })
  const body = JSON.stringify({
    assigneeUserId: 'sato@example.com',
    priority: 'medium',
    schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
    title: 'Retried create',
    workflowStatusId: 'todo',
  })
  const create = (idempotencyKey?: string, requestBody = body) => app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: requestBody,
  })

  await create('key-1')
  await create('key-1')
  await create('key-1', body.replace('Retried create', 'Changed title'))
  await create('key-2')
  await create()

  expect(inputs).toHaveLength(5)
  const [first, retry, changed, otherKey, withoutKey] = inputs
  expect(first?.idempotentIssueId).toMatch(/^web-[a-f0-9]{48}$/u)
  expect(first?.idempotentRequestDigest).toMatch(/^[a-f0-9]{64}$/u)
  expect(retry?.idempotentIssueId).toBe(first?.idempotentIssueId)
  expect(retry?.idempotentRequestDigest).toBe(first?.idempotentRequestDigest)
  expect(changed?.idempotentIssueId).toBe(first?.idempotentIssueId)
  expect(changed?.idempotentRequestDigest).not.toBe(first?.idempotentRequestDigest)
  expect(otherKey?.idempotentIssueId).not.toBe(first?.idempotentIssueId)
  expect(withoutKey).not.toHaveProperty('idempotentIssueId')
})

test('returns the stored Work Item to a retry even after the settings it was created under changed', async () => {
  const body = JSON.stringify({
    assigneeUserId: 'sato@example.com',
    priority: 'medium',
    schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
    title: 'Created before the assignee left',
    workflowStatusId: 'todo',
  })
  const create = () => app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'lost-response-key',
    },
    body,
  })
  const firstSends: CreateTeamIssueRequestBody[] = []
  configureFakeProjectClients(true, {
    issueCreateHook(input) {
      firstSends.push({ ...input })
    },
  })
  expect((await create()).status).toBe(201)
  const [firstSend] = firstSends
  if (!firstSend) throw new Error('The first send did not reach the adapter.')
  // The row the first send stored, as the adapter returns it.
  const stored = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    firstSend,
    'demo@example.com',
  )

  // Since the first send stored the Work Item, its assignee left, so a new create would fail.
  const withoutReplay = configureFakeProjectClients(true, { inactiveWorkspaceMemberKeys: ['sato@example.com'] })
  expect((await create()).status).toBeGreaterThanOrEqual(400)
  expect(withoutReplay.issueCreates).toEqual([])

  const calls = configureFakeProjectClients(true, {
    inactiveWorkspaceMemberKeys: ['sato@example.com'],
    idempotentCreateReplay: ({ issueId, requestDigest }) =>
      issueId === firstSend.idempotentIssueId && requestDigest === firstSend.idempotentRequestDigest
        ? stored
        : undefined,
  })
  const retry = await create()
  expect(retry.status).toBe(201)
  expect(await retry.json()).toMatchObject({ issue: { id: stored.issue.id, title: 'Created before the assignee left' } })
  expect(calls.issueCreates).toEqual([])

  // The Work Item Type it was created with was archived since, which a new create refuses.
  const archivedTypeConfigurations = createFakeWorkItemConfigurationClient({
    async getTeamConfiguration(_workspaceId, teamId) {
      return {
        configuration: {
          ...createTestWorkItemConfiguration('team', teamId),
          workItemTypes: [{ ...DEFAULT_WORK_ITEM_TYPE, status: 'archived' }],
        },
        inheritedFrom: 'default',
      }
    },
  })
  const archivedWithoutReplay = configureFakeProjectClients(true)
  setTestAppDependencies({ workItemConfigurations: archivedTypeConfigurations })
  const refused = await create()
  expect(refused.status).toBe(400)
  expect(await refused.json()).toMatchObject({ code: 'ArchivedWorkItemType' })
  expect(archivedWithoutReplay.issueCreates).toEqual([])

  const archivedCalls = configureFakeProjectClients(true, {
    idempotentCreateReplay: ({ issueId, requestDigest }) =>
      issueId === firstSend.idempotentIssueId && requestDigest === firstSend.idempotentRequestDigest
        ? stored
        : undefined,
  })
  setTestAppDependencies({ workItemConfigurations: archivedTypeConfigurations })
  const archivedRetry = await create()
  expect(archivedRetry.status).toBe(201)
  expect(await archivedRetry.json()).toMatchObject({ issue: { id: stored.issue.id } })
  expect(archivedCalls.issueCreates).toEqual([])
})

test('refuses a retry that reuses a create key with another body as an idempotency conflict', async () => {
  const calls = configureFakeProjectClients(true, {
    idempotentCreateReplay: () => {
      throw new ProjectDataError(
        409,
        'IdempotentWorkItemCreateConflict',
        'The deterministic Work Item ID belongs to another request.',
      )
    },
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'reused-key',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Changed title',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'IdempotentWorkItemCreateConflict' })
  expect(calls.issueCreates).toEqual([])
})

test('returns a replayed Work Item only to a creator whose Enterprise role can read Work Items', async () => {
  const body = JSON.stringify({
    assigneeUserId: 'sato@example.com',
    priority: 'medium',
    schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
    title: 'Updated since by another member',
    workflowStatusId: 'todo',
  })
  const results: Array<{ path: string; permissions: string[]; status: number; creates: number }> = []
  const scenarios = [
    { path: 'lookup', permissions: ['work-items.write'] },
    { path: 'lookup', permissions: ['work-items.read', 'work-items.write'] },
    { path: 'concurrent', permissions: ['work-items.write'] },
    { path: 'concurrent', permissions: ['work-items.read', 'work-items.write'] },
    { path: 'new', permissions: ['work-items.write'] },
  ] as const
  for (const { path, permissions } of scenarios) {
    configureFakeProjectClients(true)
    const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
      'user#demo@example.com',
      'core-team',
      JSON.parse(body),
      'demo@example.com',
    )
    // Another member changed the stored row since it was created.
    const stored = { issue: { ...created.issue, revision: 2 } }
    const calls = configureFakeProjectClients(true, path === 'lookup' ? { idempotentCreateReplay: () => stored } : {})
    if (path === 'concurrent') {
      // The early lookup missed; the adapter's create then replays the row a concurrent send stored.
      const base = getTestAppDependencies().workItems.teamIssues
      // A relation added since does not change the revision, so only the replay flag tells.
      const replayed = { issue: created.issue, idempotentReplay: true }
      setTestAppDependencies({ teamIssues: createTeamIssuesFake({ ...base, async createTeamIssue() { return replayed } }) })
    }
    const identity = new InMemoryEnterpriseIdentityClient()
    const readIdentity = identity.getSnapshot.bind(identity)
    identity.getSnapshot = async (workspaceId) => ({
      ...await readIdentity(workspaceId),
      customRoles: [{
        workspaceId,
        roleId: 'custom:work-item-creator',
        name: 'Work Item creator',
        permissions: [...permissions],
        guestAssignable: false,
        revision: 1,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }],
      roleAssignments: [{
        workspaceId,
        assignmentId: 'demo-creator',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:work-item-creator',
        scope: { workspaceId, kind: 'team', targetId: 'core-team' },
        source: 'direct',
      }],
    })
    setTestAppDependencies({ enterpriseIdentity: identity })

    const response = await app.request('/api/teams/core-team/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'enterprise-replay-key',
      },
      body,
    })
    results.push({ path, permissions: [...permissions], status: response.status, creates: calls.issueCreates.length })
  }

  expect(results).toEqual([
    { path: 'lookup', permissions: ['work-items.write'], status: 403, creates: 0 },
    { path: 'lookup', permissions: ['work-items.read', 'work-items.write'], status: 201, creates: 0 },
    { path: 'concurrent', permissions: ['work-items.write'], status: 403, creates: 0 },
    { path: 'concurrent', permissions: ['work-items.read', 'work-items.write'], status: 201, creates: 0 },
    // A Work Item this send created holds only what it wrote, so a write-only role gets it back.
    { path: 'new', permissions: ['work-items.write'], status: 201, creates: 1 },
  ])
})

test('checks a replay against the Projects the creator may read, not only those it may write', async () => {
  const statuses: Record<string, number> = {}
  const teamProjects = [
    { id: 'refero', name: 'Refero', tone: 'blue' },
    { id: 'archive', name: 'Archive', tone: 'green' },
    { id: 'other', name: 'Other', tone: 'yellow' },
  ] as const
  const body = JSON.stringify({
    assignedProjectId: 'refero',
    assigneeUserId: 'sato@example.com',
    priority: 'medium',
    schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
    title: 'Moved since it was created',
    workflowStatusId: 'todo',
  })
  for (const readProjectId of ['archive', 'other']) {
    configureFakeProjectClients(true, { teamProjects: [...teamProjects] })
    const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
      'user#demo@example.com',
      'core-team',
      JSON.parse(body),
      'demo@example.com',
    )
    // The Work Item was created in refero and has since moved to archive.
    configureFakeProjectClients(true, {
      teamProjects: [...teamProjects],
      idempotentCreateReplay: () => ({ issue: { ...created.issue, assignedProjectId: 'archive', revision: 2 } }),
    })
    const identity = new InMemoryEnterpriseIdentityClient()
    const readIdentity = identity.getSnapshot.bind(identity)
    identity.getSnapshot = async (workspaceId) => ({
      ...await readIdentity(workspaceId),
      customRoles: (['write', 'read'] as const).map((kind) => ({
        workspaceId,
        roleId: `custom:work-item-${kind}`,
        name: `Work Item ${kind}`,
        permissions: [kind === 'write' ? 'work-items.write' : 'work-items.read'],
        guestAssignable: false,
        revision: 1,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      })),
      roleAssignments: [
        { kind: 'write', projectId: 'refero' },
        { kind: 'read', projectId: readProjectId },
      ].map(({ kind, projectId }) => ({
        workspaceId,
        assignmentId: `demo-${kind}`,
        principalKind: 'member' as const,
        principalId: 'demo@example.com',
        roleId: `custom:work-item-${kind}`,
        scope: { workspaceId, kind: 'project' as const, targetId: projectId, parentTeamId: 'core-team' },
        source: 'direct' as const,
      })),
    })
    setTestAppDependencies({ enterpriseIdentity: identity })

    const response = await app.request('/api/teams/core-team/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'moved-replay-key',
      },
      body,
    })
    statuses[readProjectId] = response.status
  }

  expect(statuses).toEqual({ archive: 201, other: 403 })
})

test('requires read access to the Project a concurrent replay returns, even one the creator may write', async () => {
  const statuses: Record<string, number> = {}
  const teamProjects = [{ id: 'refero', name: 'Refero', tone: 'blue' }] as const
  const body = JSON.stringify({
    assignedProjectId: 'refero',
    assigneeUserId: 'sato@example.com',
    priority: 'medium',
    schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
    title: 'Stored by a concurrent send',
    workflowStatusId: 'todo',
  })
  for (const access of ['write-only', 'read-and-write'] as const) {
    configureFakeProjectClients(true, { teamProjects: [...teamProjects] })
    const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
      'user#demo@example.com',
      'core-team',
      JSON.parse(body),
      'demo@example.com',
    )
    const calls = configureFakeProjectClients(true, { teamProjects: [...teamProjects] })
    // The early lookup misses; the adapter's create then returns the row a concurrent same-key
    // send stored in the Project this member may write.
    const base = getTestAppDependencies().workItems.teamIssues
    setTestAppDependencies({
      teamIssues: createTeamIssuesFake({
        ...base,
        async createTeamIssue() {
          return { issue: created.issue, idempotentReplay: true }
        },
      }),
    })
    const identity = new InMemoryEnterpriseIdentityClient()
    const readIdentity = identity.getSnapshot.bind(identity)
    identity.getSnapshot = async (workspaceId) => ({
      ...await readIdentity(workspaceId),
      customRoles: [{
        workspaceId,
        roleId: 'custom:work-item-creator',
        name: 'Work Item creator',
        permissions: access === 'write-only' ? ['work-items.write'] : ['work-items.read', 'work-items.write'],
        guestAssignable: false,
        revision: 1,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }],
      roleAssignments: [{
        workspaceId,
        assignmentId: 'demo-creator',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:work-item-creator',
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' },
        source: 'direct',
      }],
    })
    setTestAppDependencies({ enterpriseIdentity: identity })

    const response = await app.request('/api/teams/core-team/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'concurrent-project-replay-key',
      },
      body,
    })
    statuses[access] = response.status
    expect(calls.issueCreates).toHaveLength(0)
  }

  expect(statuses).toEqual({ 'write-only': 403, 'read-and-write': 201 })
})

test('returns a replayed Team-level Work Item in a Team without Projects', async () => {
  const statuses: number[] = []
  const body = JSON.stringify({
    assigneeUserId: 'sato@example.com',
    priority: 'medium',
    schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
    title: 'Team-level work',
    workflowStatusId: 'todo',
  })
  for (const permissions of [
    ['teams.read', 'teams.write', 'work-items.read', 'work-items.write'],
    ['teams.read', 'teams.write', 'work-items.write'],
  ] as const) {
    configureFakeProjectClients(true, { teamProjects: [] })
    const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
      'user#demo@example.com',
      'core-team',
      JSON.parse(body),
      'demo@example.com',
    )
    configureFakeProjectClients(true, { teamProjects: [], idempotentCreateReplay: () => created })
    const identity = new InMemoryEnterpriseIdentityClient()
    const readIdentity = identity.getSnapshot.bind(identity)
    identity.getSnapshot = async (workspaceId) => ({
      ...await readIdentity(workspaceId),
      customRoles: [{
        workspaceId,
        roleId: 'custom:team-worker',
        name: 'Team worker',
        permissions: [...permissions],
        guestAssignable: false,
        revision: 1,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }],
      roleAssignments: [{
        workspaceId,
        assignmentId: 'demo-team-worker',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:team-worker',
        scope: { workspaceId, kind: 'team', targetId: 'core-team' },
        source: 'direct',
      }],
    })
    setTestAppDependencies({ enterpriseIdentity: identity })

    const response = await app.request('/api/teams/core-team/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'team-level-replay-key',
      },
      body,
    })
    statuses.push(response.status)
  }

  // The Team grant covers the Team; reading the replayed Work Item still needs work-items.read.
  expect(statuses).toEqual([201, 403])
})

test('reprojects a Work Item found by a same-key retry with the relations stored now', async () => {
  configureFakeProjectClients(true)
  const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    {
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Projection lost on the first send',
      workflowStatusId: 'todo',
    },
    'demo@example.com',
  )
  configureFakeProjectClients(true, { idempotentCreateReplay: () => created })
  const projected: string[] = []
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async listRelations(_workspaceId, _teamId, workItemId) {
        return {
          relations: [{ sourceWorkItemId: workItemId, targetWorkItemId: 'related-work-item', type: 'blocks' }],
          graphRevision: 2,
        }
      },
    }),
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'lost-projection-key',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Projection lost on the first send',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(201)
  expect(projected).toEqual([`team/core-team/issue/${created.issue.id} blocks:related-work-item`])
})

test('does not bring back the search document of an archived Work Item a same-key retry finds', async () => {
  configureFakeProjectClients(true)
  const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    {
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Archived since',
      workflowStatusId: 'todo',
    },
    'demo@example.com',
  )
  const archived = { ...created.issue, revision: created.issue.revision + 1, archivedAt: '2026-06-02T00:00:00.000Z' }
  configureFakeProjectClients(true, {
    idempotentCreateReplay: () => ({ issue: archived }),
  })
  const base = getTestAppDependencies().workItems.teamIssues
  const projected: string[] = []
  setTestAppDependencies({
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    // The Work Item is stored archived, as the repair reads it.
    teamIssues: createTeamIssuesFake({
      ...base,
      async getTeamIssueDetail() {
        return { issue: archived, activity: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'archived-replay-key',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Archived since',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(201)
  // Nothing brings it back; its document is removed again instead.
  expect(projected).toEqual([`deleted team/core-team/issue/${created.issue.id}`])
})

test('removes the search document again when a same-key retry races an archive', async () => {
  configureFakeProjectClients(true)
  const created = await getTestAppDependencies().workItems.teamIssues.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    {
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Archived meanwhile',
      workflowStatusId: 'todo',
    },
    'demo@example.com',
  )
  configureFakeProjectClients(true, { idempotentCreateReplay: () => ({ issue: created.issue }) })
  const base = getTestAppDependencies().workItems.teamIssues
  const projected: string[] = []
  let reads = 0
  setTestAppDependencies({
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    // The archive lands after the repair's first read.
    teamIssues: createTeamIssuesFake({
      ...base,
      async getTeamIssueDetail() {
        reads += 1
        return reads === 1
          ? { issue: created.issue, activity: [] }
          : {
              issue: { ...created.issue, revision: created.issue.revision + 1, archivedAt: '2026-06-02T00:00:00.000Z' },
              activity: [],
            }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'archive-race-key',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Archived meanwhile',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(201)
  expect(projected).toEqual([
    `team/core-team/issue/${created.issue.id} `,
    `deleted team/core-team/issue/${created.issue.id}`,
  ])
})

/** Workspace Search client that records which documents a request projects. */
class RecordingWorkspaceSearchClient extends DynamoDbWorkspaceSearchClient {
  /** Work Item ID and relation IDs of each document projected so far. */
  private readonly projected: string[]

  /**
   * Creates a client that never touches a table.
   *
   * @param projected - List that receives each projected document's Work Item and relation IDs.
   */
  constructor(projected: string[]) {
    super('recording-workspace-search', undefined, undefined, false)
    this.projected = projected
  }

  /**
   * Records the projected document instead of writing it.
   *
   * @param input - Document to project.
   * @returns The document as it would be stored.
   */
  override async upsertDocument(input: Parameters<DynamoDbWorkspaceSearchClient['upsertDocument']>[0]) {
    const document = createWorkspaceSearchDocument(input)
    this.projected.push(`${document.entityId} ${(document.relationIds ?? []).join(',')}`)
    return document
  }

  /**
   * Records the removed document instead of deleting it.
   *
   * @param _workspaceId - Workspace of the document.
   * @param _entityType - Entity type of the document.
   * @param entityId - Entity ID of the document.
   * @returns Always true.
   */
  override async deleteDocument(
    _workspaceId: string,
    _entityType: Parameters<DynamoDbWorkspaceSearchClient['deleteDocument']>[1],
    entityId: string,
  ) {
    this.projected.push(`deleted ${entityId}`)
    return true
  }
}

test('does not return a replayed Work Item that has moved to a Project the member cannot read', async () => {
  configureFakeProjectClients(true, {
    projectAccesses: [{ projectId: 'refero', role: 'member', teamId: 'core-team' }],
  })
  // The early lookup misses; the adapter's create then returns the row a concurrent same-key
  // send stored, which another member has since moved to a Project this member cannot read.
  const base = getTestAppDependencies().workItems.teamIssues
  const createCalls: string[] = []
  setTestAppDependencies({
    teamIssues: createTeamIssuesFake({
      ...base,
      async createTeamIssue(directoryId, teamId, input, actorUserId) {
        createCalls.push(teamId)
        const stored = await base.createTeamIssue(directoryId, teamId, input, actorUserId)
        return { issue: { ...stored.issue, assignedProjectId: 'confidential-project' }, idempotentReplay: true }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'replayed-key',
    },
    body: JSON.stringify({
      assignedProjectId: 'refero',
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Moved since',
      workflowStatusId: 'todo',
    }),
  })

  expect(createCalls).toEqual(['core-team'])
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ message: 'Project access is denied.' })
})

test('rejects a keyed Work Item create whose schedule is nested too deeply with 400', async () => {
  const calls = configureFakeProjectClients(true)
  let nested: unknown = 'leaf'
  for (let depth = 0; depth < 5_000; depth += 1) nested = { nested }

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'deep-key',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: { ...createDefaultDueDateWorkItemSchedule('2026-06-20'), extra: nested },
      title: 'Deep schedule',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ message: 'Work Item body is nested too deeply.' })
  expect(calls.issueCreates).toEqual([])
})

test('rejects a keyed Work Item create whose other fields are nested too deeply', async () => {
  const calls = configureFakeProjectClients(true)
  let nested: unknown = 'leaf'
  for (let depth = 0; depth < 5_000; depth += 1) nested = [nested]

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'deep-key',
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      customFieldValues: { deep: nested },
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Deep labels',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(400)
  expect(calls.issueCreates).toEqual([])
})

test('rejects a keyed Work Item create with a number JSON cannot write back before replaying it', async () => {
  const calls = configureFakeProjectClients(true)
  let lookups = 0
  const base = getTestAppDependencies().workItems.teamIssues
  setTestAppDependencies({
    teamIssues: createTeamIssuesFake({
      ...base,
      async findIdempotentTeamIssueCreate() {
        lookups += 1
        return undefined
      },
    }),
  })

  // The request digest would write `1e400` as `null`, so it is refused before a stored create
  // that sent `null` could be returned.
  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'non-finite-key',
    },
    body: '{"assigneeUserId":"sato@example.com","customFieldValues":{"points":1e400},"priority":"medium",'
      + `"schedule":${JSON.stringify(createDefaultDueDateWorkItemSchedule('2026-06-20'))},`
      + '"title":"Points","workflowStatusId":"todo"}',
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ message: 'Work Item body has a number that is not finite.' })
  expect(lookups).toBe(0)
  expect(calls.issueCreates).toEqual([])
})

test('rejects non-object Work Item create bodies before reading schedule fields', async () => {
  const calls = configureFakeProjectClients(true)

  for (const body of [JSON.stringify('not-an-object'), JSON.stringify([])]) {
    const response = await app.request('/api/teams/core-team/issues', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body,
    })

    expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        message: 'Work Item body must be an object.',
      })
  }

  expect(calls.issueCreates).toEqual([])
})

test('rejects a team issue assignment to a project outside the owning team', async () => {
  const calls = configureFakeProjectClients(true)

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: '不正な割り当て',
      assignedProjectId: 'unknown-project',
      assigneeUserId: 'sato@example.com',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      priority: 'medium',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(400)
  expect(calls.issueCreates).toEqual([])
})

test('rejects a team issue assignment when the user lacks target project member role', async () => {
  const calls = configureFakeProjectClients(true, {
    projectAccesses: [
      {
        projectId: 'refero',
        role: 'member',
      },
    ],
    teamProjects: [
      {
        id: 'refero',
        name: 'Refero',
        tone: 'blue',
      },
      {
        id: 'product-roadmap',
        name: 'プロダクトロードマップ',
        tone: 'yellow',
      },
    ],
  })

  const response = await app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: '権限外プロジェクトへの割り当て',
      assignedProjectId: 'product-roadmap',
      assigneeUserId: 'sato@example.com',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      priority: 'medium',
      workflowStatusId: 'todo',
    }),
  })

  expect(response.status).toBe(403)
  expect(calls.issueCreates).toEqual([])
})

test('loads team issue detail and creates comments after team access is confirmed', async () => {
  const calls = configureFakeProjectClients(true)
  const collaborationCreates: Parameters<CollaborationClient['createComment']>[0][] = []
  const collaborationComments: Awaited<ReturnType<CollaborationClient['createComment']>>[] = []
  const collaborationReads: Parameters<CollaborationClient['getThread']>[0][] = []
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      /** Returns canonical root comments and no reply preview for this detail test. */
      async getThread(input) {
        collaborationReads.push(input)
        return {
          comments: input.rootCommentId ? [] : collaborationComments,
          watch: {
            subscribed: false,
            explicit: false,
            automatic: false,
            reasons: [],
            watcherCount: 0,
          },
          presence: [],
        }
      },
      /** Persists the test comment in the in-memory canonical comment collection. */
      async createComment(input) {
        collaborationCreates.push(input)
        const comment = {
          id: 'comment-2',
          rootCommentId: 'comment-2',
          authorMemberKey: input.actorMemberKey,
          bodyMarkdown: input.bodyMarkdown,
          version: 1,
          mentionMemberKeys: [],
          createdAt: '2026-06-08T02:00:00.000Z',
          updatedAt: '2026-06-08T02:00:00.000Z',
          acceptedResolutions: [],
          reactions: [],
        }
        collaborationComments.push(comment)
        return comment
      },
    }),
  })

  const detailResponse = await app.request('/api/teams/core-team/issues/onboarding-friction', {
    headers: {
      Authorization: 'Bearer test-token',
    },
  })

  expect(detailResponse.status).toBe(200)
  const detailBody = await detailResponse.json()
  expect(detailBody).toMatchObject({
    issue: {
      id: 'onboarding-friction',
      assigneeEmail: 'sato@example.com',
    },
    activity: [
      {
        id: 'activity-1',
        type: 'created',
      },
    ],
  })
  expect(detailBody).not.toHaveProperty('comments')
  expect(collaborationReads).toEqual([])

  const commentResponse = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      bodyMarkdown: '追加コメント',
    }),
  })

  expect(commentResponse.status).toBe(201)
  const commentResponseBody = await commentResponse.json()
  expect(commentResponseBody).toMatchObject({
    comment: {
      id: 'comment-2',
      authorMemberKey: 'demo@example.com',
      bodyMarkdown: '追加コメント',
      version: 1,
    },
    activity: {
      id: 'comment-2',
      type: 'commented',
      actorUserId: 'demo@example.com',
      summary: 'Comment was added.',
      createdAt: '2026-06-08T02:00:00.000Z',
    },
  })
  expect(commentResponseBody.comment).not.toHaveProperty('actorUserId')
  expect(commentResponseBody.comment).not.toHaveProperty('body')
  expect(calls.issueDetails).toEqual([
    {
      directoryId: 'user#demo@example.com',
      teamId: 'core-team',
      issueId: 'onboarding-friction',
      readOptions: { consistentIssueRead: true },
    },
    {
      directoryId: 'user#demo@example.com',
      teamId: 'core-team',
      issueId: 'onboarding-friction',
      readOptions: { consistentIssueRead: true, includeEvents: false },
    },
  ])
  expect(collaborationCreates).toHaveLength(1)
  expect(collaborationCreates[0]).toMatchObject({
    actorMemberKey: 'demo@example.com',
    bodyMarkdown: '追加コメント',
    entityKey: 'user#demo@example.com#work-item#team/core-team/issue/onboarding-friction',
    assigneeMemberKey: 'sato@example.com',
    authorizationConditionChecks: expect.arrayContaining([
      expect.objectContaining({
        ConditionCheck: expect.objectContaining({
          TableName: 'DirectoryTable',
          Key: { directoryId: 'user#demo@example.com', entryKey: 'TEAM#core-team' },
        }),
      }),
      expect.objectContaining({
        ConditionCheck: expect.objectContaining({
          TableName: 'DirectoryTable',
          Key: { directoryId: 'user#demo@example.com', entryKey: 'PROJECT#refero' },
        }),
      }),
      expect.objectContaining({
        ConditionCheck: expect.objectContaining({
          TableName: 'WorkspaceAccessTable',
          Key: { workspaceId: 'user#demo@example.com', recordKey: 'MEMBER#demo@example.com' },
        }),
      }),
      expect.objectContaining({
        ConditionCheck: expect.objectContaining({
          TableName: 'DirectoryTable',
          Key: {
            directoryId: 'user#demo@example.com',
            entryKey: 'PROJECT_MEMBER#refero#demo@example.com',
          },
        }),
      }),
    ]),
  })

  const collaborationResponse = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration',
    { headers: { Authorization: 'Bearer test-token' } },
  )
  expect(collaborationResponse.status).toBe(200)
  expect(await collaborationResponse.json()).toMatchObject({
    comments: [
      { id: 'comment-2', bodyMarkdown: '追加コメント' },
    ],
  })
})

test('returns the complete Team Issue activity without reading collaboration comments', async () => {
  const calls = configureFakeProjectClients(true)
  const defaultTeamIssues = getTestAppDependencies().workItems.teamIssues
  const completeActivity = Array.from({ length: 60 }, (_, index) => ({
    id: `activity-${index}`,
    type: 'created' as const,
    actorUserId: 'demo@example.com',
    summary: `Activity ${index}`,
    createdAt: `2026-06-08T00:${String(index).padStart(2, '0')}:00.000Z`,
  }))
  setTestAppDependencies({
    teamIssues: {
      ...defaultTeamIssues,
      async getTeamIssueDetail(directoryId, teamId, issueId, options) {
        const detail = await defaultTeamIssues.getTeamIssueDetail(
          directoryId,
          teamId,
          issueId,
          options,
        )
        return { ...detail, activity: completeActivity }
      },
    },
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(200)
  const responseBody = await response.json()
  expect(responseBody.activity).toHaveLength(60)
  expect(responseBody).not.toHaveProperty('comments')
  expect(calls.issueDetails.map(({ readOptions }) => readOptions)).toEqual([
    { consistentIssueRead: true },
  ])
})

test('returns the canonical comment response for bodyMarkdown requests', async () => {
  configureFakeProjectClients(true)
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async createComment(input) {
        return {
          id: 'canonical-comment',
          rootCommentId: 'canonical-comment',
          authorMemberKey: input.actorMemberKey,
          bodyMarkdown: input.bodyMarkdown,
          version: 1,
          mentionMemberKeys: [],
          createdAt: '2026-06-08T03:00:00.000Z',
          updatedAt: '2026-06-08T03:00:00.000Z',
          acceptedResolutions: [],
          reactions: [],
        }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ bodyMarkdown: 'Canonical comment' }),
  })

  expect(response.status).toBe(201)
  const responseBody = await response.json()
  expect(responseBody).toMatchObject({
    comment: {
      id: 'canonical-comment',
      authorMemberKey: 'demo@example.com',
      bodyMarkdown: 'Canonical comment',
      version: 1,
    },
  })
  expect(responseBody.comment).not.toHaveProperty('actorUserId')
  expect(responseBody.comment).not.toHaveProperty('body')
})

test('requires bodyMarkdown when creating a comment', async () => {
  configureFakeProjectClients(true)
  let writes = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async createComment() {
        writes += 1
        throw new Error('A comment without bodyMarkdown must not be written.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ body: 'Plain body field' }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ message: 'Issue comment body is required.' })
  expect(writes).toBe(0)
})

/** Verifies that comment creation fails closed when authorization fencing is empty. */
test('rejects comment creation without authorization condition checks', async () => {
  configureFakeProjectClients(true)
  const projectDirectory = getTestAppDependencies().workspace.projectDirectory
  projectDirectory.createActiveReferenceConditionChecks = async () => []
  let writes = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async createComment() {
        writes += 1
        throw new Error('Collaboration comment must not be written.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ bodyMarkdown: 'Unfenced comment' }),
  })

  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({
    code: 'CollaborationAuthorizationUnavailable',
    message: 'Comment authorization fencing is unavailable. Retry the request.',
  })
  expect(writes).toBe(0)
})

test('omits relations whose target Project is outside the viewer access scope', async () => {
  const calls = configureFakeProjectClients(true, {
    detailAssignedProjectIds: { 'onboarding-friction': 'private-project' },
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
  })
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async listRelations() {
        return {
          graphRevision: 2,
          relations: [{
            sourceWorkItemId: 'work-item-1',
            targetWorkItemId: 'onboarding-friction',
            type: 'related',
            createdAt: '2026-07-14T00:00:00.000Z',
          }, {
            sourceWorkItemId: 'work-item-1',
            targetWorkItemId: 'onboarding-friction',
            type: 'blocks',
            createdAt: '2026-07-14T00:01:00.000Z',
          }],
        }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/work-item-1', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    relations: [],
    relationGraphRevision: 2,
  })
  expect(calls.issueReads).toEqual([])
  expect(calls.issueDetails).toEqual([
    {
      directoryId: 'user#demo@example.com',
      teamId: 'core-team',
      issueId: 'work-item-1',
      readOptions: { consistentIssueRead: true },
    },
    {
      directoryId: 'user#demo@example.com',
      teamId: 'core-team',
      issueId: 'onboarding-friction',
      readOptions: { consistentIssueRead: true, includeEvents: false },
    },
  ])
})

test('loads deduplicated relation targets with bounded concurrency and preserves relation order', async () => {
  const targetWorkItemIds = Array.from({ length: 12 }, (_, index) => `target-${index}`)
  const relations = [
    ...targetWorkItemIds.map((targetWorkItemId, index) => ({
      sourceWorkItemId: 'source-work-item',
      targetWorkItemId,
      type: 'related' as const,
      createdAt: `2026-07-14T00:${String(index).padStart(2, '0')}:00.000Z`,
    })),
    {
      sourceWorkItemId: 'source-work-item',
      targetWorkItemId: targetWorkItemIds[0] as string,
      type: 'blocks' as const,
      createdAt: '2026-07-14T01:00:00.000Z',
    },
  ]
  let activeTargetReads = 0
  let maximumActiveTargetReads = 0
  const calls = configureFakeProjectClients(true, {
    async detailReadHook(issueId) {
      if (!issueId.startsWith('target-')) return
      activeTargetReads += 1
      maximumActiveTargetReads = Math.max(maximumActiveTargetReads, activeTargetReads)
      await Promise.resolve()
      activeTargetReads -= 1
    },
  })
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async listRelations() {
        return { graphRevision: 4, relations }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/source-work-item', {
    headers: { Authorization: 'Bearer test-token' },
  })
  const body = await response.json() as { relations: Array<{ targetWorkItemId: string }> }

  expect(response.status).toBe(200)
  expect(maximumActiveTargetReads).toBe(8)
  expect(calls.issueReads).toEqual([])
  expect(
    calls.issueDetails
      .filter(({ issueId }) => issueId.startsWith('target-'))
      .map(({ issueId }) => issueId),
  ).toEqual(targetWorkItemIds)
  expect(body.relations.map(({ targetWorkItemId }) => targetWorkItemId)).toEqual(
    relations.map(({ targetWorkItemId }) => targetWorkItemId),
  )
})

test('fails closed when a persisted relation target Work Item is missing', async () => {
  const calls = configureFakeProjectClients(true, {
    detailMissingIssueIds: ['missing-target'],
  })
  setTestAppDependencies({
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async listRelations() {
        return {
          graphRevision: 3,
          relations: [{
            sourceWorkItemId: 'work-item-1',
            targetWorkItemId: 'missing-target',
            type: 'related',
            createdAt: '2026-07-14T00:00:00.000Z',
          }],
        }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/work-item-1', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({
    code: 'WorkItemRelationInconsistent',
    message: 'A relation target Work Item is missing.',
  })
  expect(calls.issueReads).toEqual([])
  expect(calls.issueDetails.map(({ issueId, readOptions }) => ({ issueId, readOptions }))).toEqual([
    {
      issueId: 'work-item-1',
      readOptions: { consistentIssueRead: true },
    },
    {
      issueId: 'missing-target',
      readOptions: { consistentIssueRead: true, includeEvents: false },
    },
  ])
})

test('returns persisted collaboration comments and reply cursors', async () => {
  const calls = configureFakeProjectClients(true)
  const threadInputs: Parameters<CollaborationClient['getThread']>[0][] = []
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getThread(input) {
        threadInputs.push(input)
        const pageBase = {
          watch: {
            subscribed: true,
            explicit: true,
            automatic: false,
            reasons: ['manual'],
            watcherCount: 2,
          },
          presence: [],
        }
        if (input.rootCommentId) {
          return {
            ...pageBase,
            comments: [{
              id: 'stored-reply',
              rootCommentId: input.rootCommentId,
              parentCommentId: input.rootCommentId,
              authorMemberKey: 'sato@example.com',
              bodyMarkdown: 'Persisted reply',
              version: 1,
              mentionMemberKeys: [],
              createdAt: '2026-07-12T00:01:00.000Z',
              updatedAt: '2026-07-12T00:01:00.000Z',
              acceptedResolutions: [],
              reactions: [],
            }],
            nextCursor: 'older-replies',
          }
        }
        return {
          ...pageBase,
          comments: [{
            id: 'stored-root',
            rootCommentId: 'stored-root',
            authorMemberKey: 'demo@example.com',
            bodyMarkdown: 'Persisted root',
            version: 2,
            mentionMemberKeys: [],
            createdAt: '2026-07-12T00:00:00.000Z',
            updatedAt: '2026-07-12T00:00:30.000Z',
            editedAt: '2026-07-12T00:00:30.000Z',
            acceptedResolutions: [],
            reactions: [],
          }],
        }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/collaboration', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const responseBody = await response.json()
  expect(responseBody).toMatchObject({
    comments: [
      { id: 'stored-root' },
      { id: 'stored-reply' },
    ],
    replyNextCursors: { 'stored-root': 'older-replies' },
  })
  expect(responseBody.comments).toEqual(
    expect.not.arrayContaining([
      expect.objectContaining({ source: expect.anything() }),
    ]),
  )
  expect(threadInputs).toHaveLength(2)
  expect(threadInputs[0]?.rootCommentId).toBeUndefined()
  expect(threadInputs[0]?.limit).toBe(10)
  expect(threadInputs[1]).toMatchObject({
    rootCommentId: 'stored-root',
    limit: 5,
    includeScopeState: false,
  })
  expect(calls.issueDetails).toEqual([{
    directoryId: 'user#demo@example.com',
    teamId: 'core-team',
    issueId: 'onboarding-friction',
    readOptions: {
      consistentIssueRead: true,
      includeEvents: false,
    },
  }])
})

test('rejects a collaboration page whose canonical comments exceed the byte budget', async () => {
  configureFakeProjectClients(true)
  const bodyMarkdown = 'x'.repeat(20_000)
  const oversizedComments = Array.from({ length: 220 }, (_, index) => ({
    id: `collaboration-payload-comment-${index}`,
    rootCommentId: `collaboration-payload-comment-${index}`,
    authorMemberKey: 'author@example.com',
    bodyMarkdown,
    version: 1,
    mentionMemberKeys: [],
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    acceptedResolutions: [],
    reactions: [],
  }))
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getThread(input) {
        return {
          comments: input.rootCommentId ? [] : oversizedComments,
          watch: {
            subscribed: false,
            explicit: false,
            automatic: false,
            reasons: [],
            watcherCount: 0,
          },
          presence: [],
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(413)
  expect(await response.json()).toEqual({
    code: 'CollaborationThreadPayloadTooLarge',
    message: 'Collaboration comments exceed the supported response size.',
  })
})

test('rejects a non-finite collaboration page limit', async () => {
  configureFakeProjectClients(true)

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration?limit=abc',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    code: 'InvalidCollaborationCursor',
    message: 'Page limit is invalid.',
  })
})

test('rejects a fractional collaboration page limit', async () => {
  configureFakeProjectClients(true)

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration?limit=2.5',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    code: 'InvalidCollaborationCursor',
    message: 'Page limit is invalid.',
  })
})

test('rejects non-positive collaboration page limits', async () => {
  configureFakeProjectClients(true)

  for (const limit of ['0', '-1']) {
    const response = await app.request(
      `/api/teams/core-team/issues/onboarding-friction/collaboration?limit=${limit}`,
      { headers: { Authorization: 'Bearer test-token' } },
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: 'InvalidCollaborationCursor',
      message: 'Page limit is invalid.',
    })
  }
})

test('serves one requested reply page without refetching reply roots', async () => {
  configureFakeProjectClients(true)
  const threadInputs: Parameters<CollaborationClient['getThread']>[0][] = []
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getThread(input) {
        threadInputs.push(input)
        return {
          comments: [{
            id: 'stored-reply-page',
            rootCommentId: input.rootCommentId ?? 'stored-root',
            parentCommentId: input.rootCommentId ?? 'stored-root',
            authorMemberKey: 'sato@example.com',
            bodyMarkdown: 'Persisted reply page',
            version: 1,
            mentionMemberKeys: [],
            createdAt: '2026-07-12T00:01:00.000Z',
            updatedAt: '2026-07-12T00:01:00.000Z',
            acceptedResolutions: [],
            reactions: [],
          }],
          nextCursor: 'older-replies',
          watch: {
            subscribed: true,
            explicit: true,
            automatic: false,
            reasons: ['manual'],
            watcherCount: 2,
          },
          presence: [],
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration?rootCommentId=stored-root&cursor=reply-cursor',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    comments: [{ id: 'stored-reply-page' }],
    nextCursor: 'older-replies',
    replyRootCommentId: 'stored-root',
  })
  expect(threadInputs).toHaveLength(1)
  expect(threadInputs[0]).toMatchObject({
    rootCommentId: 'stored-root',
    cursor: 'reply-cursor',
    limit: 20,
  })
})

test('rejects retired collaboration cursors through the canonical discussion reader', async () => {
  configureFakeProjectClients(true)
  setTestAppDependencies({
    collaboration: new DynamoDbCollaborationClient(
      'collaboration-table',
      'issue-table',
      undefined,
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })),
      new DynamoDBClient({ region: 'us-east-1' }),
      false,
    ),
  })

  for (const cursor of ['legacy.old', 'legacy.initial', 'mixed.eyJ2ZXJzaW9uIjoxfQ']) {
    const response = await app.request(
      `/api/teams/core-team/issues/onboarding-friction/collaboration?cursor=${cursor}`,
      { headers: { Authorization: 'Bearer test-token' } },
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidCollaborationCursor' })
  }
})

test('keeps a departed author in history while blocking deactivated member mutations', async () => {
  configureFakeProjectClients(true, {
    inactiveWorkspaceMemberKeys: ['departed@example.com'],
  })
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getThread(input) {
        return {
          comments: input.rootCommentId
            ? []
            : [{
                id: 'departed-comment',
                rootCommentId: 'departed-comment',
                authorMemberKey: 'departed@example.com',
                bodyMarkdown: 'This decision remains in history.',
                version: 1,
                mentionMemberKeys: [],
                createdAt: '2026-07-12T00:00:00.000Z',
                updatedAt: '2026-07-12T00:00:00.000Z',
                acceptedResolutions: [],
                reactions: [],
              }],
          watch: {
            subscribed: false,
            explicit: false,
            automatic: false,
            reasons: [],
            watcherCount: 0,
          },
          presence: [],
        }
      },
      async getCommentSnapshot(input) {
        return {
          id: input.commentId,
          rootCommentId: input.commentId,
          authorMemberKey: 'demo@example.com',
          bodyMarkdown: 'Search body',
          version: 1,
          mentionMemberKeys: [],
          createdAt: '2026-06-08T01:00:00.000Z',
          updatedAt: '2026-06-08T01:00:00.000Z',
          acceptedResolutions: [],
          reactions: [],
        }
      },
    }),
  })

  const historyResponse = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration',
    { headers: { Authorization: 'Bearer test-token' } },
  )
  expect(historyResponse.status).toBe(200)
  const history = await historyResponse.json() as { comments: unknown[] }
  expect(history.comments).toContainEqual(expect.objectContaining({
    id: 'departed-comment',
    authorMemberKey: 'departed@example.com',
    bodyMarkdown: 'This decision remains in history.',
  }))

  configureFakeProjectClients(true, { workspaceStatus: 'deactivated' })
  let mutationCalls = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async updateComment() {
        mutationCalls += 1
        throw new Error('A deactivated member must not reach the collaboration store.')
      },
    }),
  })
  const mutationResponse = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/comments/departed-comment',
    {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bodyMarkdown: 'Changed', expectedVersion: 1 }),
    },
  )

  expect(mutationResponse.status).toBe(403)
  expect(mutationCalls).toBe(0)
})

test('marks roots and replies in a resolved thread as non-replyable', async () => {
  configureFakeProjectClients(true)
  const root = {
    id: 'resolved-root',
    rootCommentId: 'resolved-root',
    authorMemberKey: 'demo@example.com',
    bodyMarkdown: 'Resolved decision',
    version: 2,
    mentionMemberKeys: [],
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:01:00.000Z',
    resolvedAt: '2026-07-12T00:01:00.000Z',
    acceptedResolutions: [],
    reactions: [],
  }
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getThread(input) {
        return {
          comments: input.rootCommentId
            ? [{
                ...root,
                id: 'resolved-reply',
                parentCommentId: root.id,
                resolvedAt: undefined,
              }]
            : [root],
          watch: {
            subscribed: false,
            explicit: false,
            automatic: false,
            reasons: [],
            watcherCount: 0,
          },
          presence: [],
          ...(input.rootCommentId ? { threadResolved: true } : {}),
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/collaboration',
    { headers: { Authorization: 'Bearer test-token' } },
  )
  expect(response.status).toBe(200)
  const body = await response.json() as {
    comments: Array<{ id: string; capabilities: { canReply: boolean } }>
  }
  expect(body.comments.find((comment) => comment.id === 'resolved-root')?.capabilities.canReply)
    .toBe(false)
  expect(body.comments.find((comment) => comment.id === 'resolved-reply')?.capabilities.canReply)
    .toBe(false)
})

test('denies collaboration reads without Work Item viewer access', async () => {
  configureFakeProjectClients(false)
  let reads = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getThread() {
        reads += 1
        throw new Error('Collaboration store must not be called.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/collaboration', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(403)
  expect(reads).toBe(0)
})

test('keeps guest members read-only for collaboration mutations', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'guest' })
  let writes = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async createComment() {
        writes += 1
        throw new Error('Collaboration store must not be called.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ bodyMarkdown: 'Guest comment' }),
  })

  expect(response.status).toBe(403)
  expect(writes).toBe(0)
})

test('returns a client error when a comment mentions an inactive Workspace member', async () => {
  configureFakeProjectClients(true, { inactiveWorkspaceMemberKeys: ['inactive@example.com'] })
  let writes = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async createComment() {
        writes += 1
        throw new Error('Collaboration store must not be called.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      bodyMarkdown: 'Please review this, @Inactive.',
      mentionMemberKeys: ['inactive@example.com'],
    }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    message: 'Mentioned Workspace member "inactive@example.com" is not active.',
  })
  expect(writes).toBe(0)
})

test('allows active system administrators to be mentioned without project membership', async () => {
  for (const unassignedIssue of [false, true]) {
    configureFakeProjectClients(true, {
      mentionAccessDeniedMemberKeys: ['admin@example.com'],
      systemAdminMemberKeys: ['admin@example.com'],
      unassignedIssue,
    })
    const writes: Parameters<CollaborationClient['createComment']>[0][] = []
    setTestAppDependencies({
      collaboration: createCollaborationStub({
        async createComment(input) {
          writes.push(input)
          return {
            id: `admin-mention-${unassignedIssue ? 'team' : 'project'}`,
            rootCommentId: `admin-mention-${unassignedIssue ? 'team' : 'project'}`,
            authorMemberKey: input.actorMemberKey,
            bodyMarkdown: input.bodyMarkdown,
            version: 1,
            mentionMemberKeys: input.mentionMemberKeys ?? [],
            createdAt: '2026-07-12T00:00:00.000Z',
            updatedAt: '2026-07-12T00:00:00.000Z',
            acceptedResolutions: [],
            reactions: [],
          }
        },
      }),
    })

    const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bodyMarkdown: 'Please review this, @Admin.',
        mentionMemberKeys: ['admin@example.com'],
      }),
    })

    expect(response.status).toBe(201)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.mentionMemberKeys).toEqual(['admin@example.com'])
  }
})

test('allows a member who can view only through a personal Enterprise role to be mentioned', async () => {
  for (const unassignedIssue of [false, true]) {
    configureFakeProjectClients(true, {
      mentionAccessDeniedMemberKeys: ['pmo@example.com'],
      unassignedIssue,
    })
    const identity = new InMemoryEnterpriseIdentityClient()
    const readIdentity = identity.getSnapshot.bind(identity)
    identity.getSnapshot = async (workspaceId) => ({
      ...await readIdentity(workspaceId),
      roleAssignments: [{
        workspaceId,
        assignmentId: 'pmo-portfolio-viewer',
        principalKind: 'member',
        principalId: 'pmo@example.com',
        roleId: 'workspace:portfolio-viewer',
        scope: { workspaceId, kind: 'workspace' },
        source: 'direct',
      }],
    })
    const writes: Parameters<CollaborationClient['createComment']>[0][] = []
    setTestAppDependencies({
      enterpriseIdentity: identity,
      collaboration: createCollaborationStub({
        async createComment(input) {
          writes.push(input)
          return {
            id: 'pmo-mention',
            rootCommentId: 'pmo-mention',
            authorMemberKey: input.actorMemberKey,
            bodyMarkdown: input.bodyMarkdown,
            version: 1,
            mentionMemberKeys: input.mentionMemberKeys ?? [],
            createdAt: '2026-07-12T00:00:00.000Z',
            updatedAt: '2026-07-12T00:00:00.000Z',
            acceptedResolutions: [],
            reactions: [],
          }
        },
      }),
    })

    const mention = (memberKey: string) => app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bodyMarkdown: 'Please review this.',
        mentionMemberKeys: [memberKey],
      }),
    })

    expect((await mention('pmo@example.com')).status).toBe(201)
    expect(writes.map((write) => write.mentionMemberKeys)).toEqual([['pmo@example.com']])
  }
})

test('rejects a mention whose legacy Project membership Enterprise no longer honors', async () => {
  configureFakeProjectClients(true, { role: 'manager' })
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (workspaceId) => ({
    ...await readIdentity(workspaceId),
    roleAssignments: [{
      workspaceId,
      assignmentId: 'sato-auditor',
      principalKind: 'member',
      principalId: 'sato@example.com',
      roleId: 'workspace:auditor',
      scope: { workspaceId, kind: 'workspace' },
      source: 'direct',
    }],
  })
  let writes = 0
  setTestAppDependencies({
    enterpriseIdentity: identity,
    collaboration: createCollaborationStub({
      async createComment() {
        writes += 1
        throw new Error('Collaboration store must not be called.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/onboarding-friction/comments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      bodyMarkdown: 'Please review this, @Sato.',
      mentionMemberKeys: ['sato@example.com'],
    }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    message: 'Mentioned Workspace member "sato@example.com" cannot view the assigned project.',
  })
  expect(writes).toBe(0)
})

test('allows a Workspace owner with viewer access to moderate a comment', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'owner' })
  const deletes: Parameters<CollaborationClient['deleteComment']>[0][] = []
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async deleteComment(input) {
        deletes.push(input)
        return {
          id: input.commentId,
          rootCommentId: input.commentId,
          authorMemberKey: 'sato@example.com',
          bodyMarkdown: '',
          version: 2,
          mentionMemberKeys: [],
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:01:00.000Z',
          deletedAt: '2026-07-12T00:01:00.000Z',
          acceptedResolutions: [],
          reactions: [],
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/comments/comment-1',
    {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(deletes).toHaveLength(1)
  expect(deletes[0]?.canModerate).toBe(true)
})

test('allows an assigned project manager to moderate another member comment', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const deletes: Parameters<CollaborationClient['deleteComment']>[0][] = []
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async deleteComment(input) {
        deletes.push(input)
        return {
          id: input.commentId,
          rootCommentId: input.commentId,
          authorMemberKey: 'sato@example.com',
          bodyMarkdown: '',
          version: 2,
          mentionMemberKeys: [],
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:01:00.000Z',
          deletedAt: '2026-07-12T00:01:00.000Z',
          acceptedResolutions: [],
          reactions: [],
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/comments/comment-1',
    {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(deletes[0]?.canModerate).toBe(true)
})

test('denies a project viewer from deleting another member comment', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  let deletes = 0
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async deleteComment() {
        deletes += 1
        throw new CollaborationError(403, 'CommentDeleteDenied', 'Comment delete permission is required.')
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/onboarding-friction/comments/comment-1',
    {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    },
  )

  expect(response.status).toBe(403)
  expect(deletes).toBe(1)
})

test('reads and changes project watcher state through the project scope', async () => {
  configureFakeProjectClients(true)
  const reads: Parameters<CollaborationClient['getWatcherState']>[0][] = []
  const writes: Parameters<CollaborationClient['subscribe']>[0][] = []
  const watch = {
    subscribed: true,
    explicit: true,
    automatic: false,
    reasons: ['manual'],
    watcherCount: 3,
  }
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getWatcherState(input) {
        reads.push(input)
        return watch
      },
      async subscribe(input) {
        writes.push(input)
        return watch
      },
    }),
  })

  const readResponse = await app.request('/api/projects/refero/watch', {
    headers: { Authorization: 'Bearer test-token' },
  })
  const writeResponse = await app.request('/api/projects/refero/watch', {
    method: 'PUT',
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(readResponse.status).toBe(200)
  expect(writeResponse.status).toBe(200)
  expect(reads).toEqual([{
    entityKey: 'user#demo@example.com#project#refero',
    memberKey: 'demo@example.com',
  }])
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    workspaceId: 'user#demo@example.com',
    entityKey: 'user#demo@example.com#project#refero',
    projectId: 'refero',
    memberKey: 'demo@example.com',
  })
})

test('issues a one-time realtime ticket only after Work Item viewer access is confirmed', async () => {
  configureFakeProjectClients(true)
  const ticketInputs: Array<Record<string, unknown>> = []
  setTestAppDependencies({
    realtimeTickets: {
      async createTicket(input) {
        ticketInputs.push(input)

        return {
          ticket: 'one-time-ticket',
          websocketUrl: 'wss://realtime.example.com/dev',
          expiresAt: '2026-07-12T00:01:00.000Z',
        }
      },
      async createDocumentTicket() {
        throw new Error('Document tickets are not used by this test.')
      },
    },
  })

  const response = await app.request('/api/realtime/tickets', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      teamId: 'core-team',
      issueId: 'onboarding-friction',
    }),
  })

  expect(response.status).toBe(201)
  expect(await response.json()).toEqual({
    ticket: 'one-time-ticket',
    websocketUrl: 'wss://realtime.example.com/dev',
    expiresAt: '2026-07-12T00:01:00.000Z',
  })
  expect(ticketInputs).toHaveLength(1)
  expect(ticketInputs[0]).toMatchObject({
    workspaceId: 'user#demo@example.com',
    memberKey: 'demo@example.com',
    teamId: 'core-team',
    issueId: 'onboarding-friction',
    projectId: 'refero',
    systemAdmin: false,
    canWrite: true,
    scopeKey: 'user#demo@example.com#work-item#team/core-team/issue/onboarding-friction',
    authenticationSessionId: expect.any(String),
    authenticationMethods: [],
    clientIp: 'transport-unavailable',
  })
  expect(ticketInputs[0]?.authenticatedAt).toEqual(expect.any(Number))
  expect(ticketInputs[0]?.tokenExpiresAt).toEqual(expect.any(Number))
})

test('resolves a Work Item key to a Work Item the caller can read', async () => {
  const calls = configureFakeProjectClients(true, {
    workItemKeyLocations: {
      'CT-12': { key: 'CT-12', teamId: 'core-team', workItemId: 'onboarding-friction' },
    },
    detailKeys: { 'onboarding-friction': 'CT-12' },
  })

  const response = await app.request('/api/work-items/keys/ct-12', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    key: 'CT-12',
    teamId: 'core-team',
    workItemId: 'onboarding-friction',
  })
  expect(calls.issueDetails).toEqual([expect.objectContaining({
    teamId: 'core-team',
    issueId: 'onboarding-friction',
  })])
})

test.each([
  ['an unused key', true, 'CT-99'],
  ['text that is not a key', true, 'onboarding-friction'],
  ['a deleted Work Item', true, 'CT-13'],
  ['a Work Item in a Team the caller cannot read', false, 'CT-12'],
  // A deleted Work Item keeps its key row; its fixed ID was later created again with key CT-12.
  ['the old key of a Work Item ID created again', true, 'CT-11'],
])('answers 404 for %s', async (_case, hasAccess, key) => {
  configureFakeProjectClients(hasAccess, {
    workItemKeyLocations: {
      'CT-11': { key: 'CT-11', teamId: 'core-team', workItemId: 'onboarding-friction' },
      'CT-12': { key: 'CT-12', teamId: 'core-team', workItemId: 'onboarding-friction' },
      'CT-13': { key: 'CT-13', teamId: 'core-team', workItemId: 'wireframe' },
    },
    detailKeys: { 'onboarding-friction': 'CT-12' },
  })

  const response = await app.request(`/api/work-items/keys/${key}`, {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(404)
  expect(await response.json()).toEqual({
    code: 'WorkItemKeyNotFound',
    message: 'No readable Work Item has this key.',
  })
})

test('lists only the key prefixes of Teams the caller can read', async () => {
  configureFakeProjectClients(true, {
    workItemKeyPrefixes: [
      { keyPrefix: 'CT', teamId: 'core-team' },
      { keyPrefix: 'CT2', teamId: 'core-team' },
      { keyPrefix: 'HID', teamId: 'hidden-team' },
    ],
  })

  const response = await app.request('/api/work-items/key-prefixes', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ prefixes: ['CT', 'CT2'] })
})

test('lists no key prefixes for a caller without Team access', async () => {
  configureFakeProjectClients(false, {
    workItemKeyPrefixes: [{ keyPrefix: 'CT', teamId: 'core-team' }],
  })

  const response = await app.request('/api/work-items/key-prefixes', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ prefixes: [] })
})

test('requires a bearer token to list Work Item key prefixes', async () => {
  configureFakeProjectClients(true)

  expect((await app.request('/api/work-items/key-prefixes')).status).toBe(401)
})

test('requires a bearer token to resolve a Work Item key', async () => {
  configureFakeProjectClients(true)

  const response = await app.request('/api/work-items/keys/CT-12')

  expect(response.status).toBe(401)
})

/**
 * Creates a relation audit event of `work-item-1` with the given private endpoint metadata.
 *
 * @param eventType - Relation audit event type.
 * @param metadata - Endpoint fields the relation adapter records.
 * @returns A normalized audit event.
 */
function createRelationActivityEvent(eventType: string, metadata: Record<string, string>) {
  return createAuditEvent({
    context: createMutationAuditContext({
      workspaceId: 'user#demo@example.com',
      actor: { id: 'demo@example.com', kind: 'user', displayName: 'Demo User' },
      idempotencyKey: `relation-activity-${eventType}-${Object.values(metadata).join('-')}`,
      occurredAt: '2026-07-14T00:00:00.000Z',
      request: { method: 'POST', path: '/api/teams/core-team/issues/work-item-1/relations', body: {} },
      source: { kind: 'api' },
    }),
    eventType,
    entity: { type: 'work-item', id: 'team/core-team/issue/work-item-1' },
    target: { type: 'work-item', id: 'team/core-team/issue/work-item-1' },
    action: eventType.slice('work-item.'.length),
    summary: 'A related Work Item was linked.',
    metadata: {
      adapter: 'work-item-relation',
      actorMemberKey: 'demo@example.com',
      teamId: 'core-team',
      issueId: 'work-item-1',
      ...metadata,
    },
    expiresAt: 2_000_000_000,
  })
}

test('shows relation activity endpoints only when the viewer can read their Project', async () => {
  const calls = configureFakeProjectClients(true, {
    detailAssignedProjectIds: { 'hidden-item': 'private-project' },
    detailKeys: { 'visible-item': 'CT-7' },
    detailMissingIssueIds: ['deleted-item'],
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
  })
  const events = [
    createRelationActivityEvent('work-item.relation-added', {
      relationType: 'related',
      relatedWorkItemId: 'visible-item',
    }),
    createRelationActivityEvent('work-item.blocker-added', {
      relationType: 'blockedBy',
      relatedWorkItemId: 'hidden-item',
    }),
    createRelationActivityEvent('work-item.parent-changed', {
      relationType: 'parent',
      parentWorkItemId: 'visible-item',
      previousParentWorkItemId: 'deleted-item',
    }),
  ]
  setTestAppDependencies({
    auditEvents: {
      async getEvent() {
        return undefined
      },
      async query() {
        return { events }
      },
    },
  })

  const response = await app.request('/api/teams/core-team/issues/work-item-1/activity', {
    headers: { Authorization: 'Bearer test-token' },
  })
  const body = await response.json() as { events: Array<Record<string, unknown>> }

  expect(response.status).toBe(200)
  const visible = {
    id: 'visible-item',
    teamId: 'core-team',
    key: 'CT-7',
    title: '初回オンボーディングの離脱要因を減らす',
  }
  expect(body.events[0]?.relatedWorkItem).toEqual(visible)
  expect(body.events[1]).not.toHaveProperty('relatedWorkItem')
  expect(body.events[2]?.parentWorkItem).toEqual(visible)
  expect(body.events[2]).not.toHaveProperty('previousParentWorkItem')
  for (const event of body.events) {
    expect(event.metadata).not.toHaveProperty('relatedWorkItemId')
    expect(event.metadata).not.toHaveProperty('parentWorkItemId')
    expect(event.metadata).not.toHaveProperty('previousParentWorkItemId')
  }
  expect(calls.issueDetails.map(({ issueId }) => issueId)).toEqual([
    'work-item-1',
    'visible-item',
    'hidden-item',
    'deleted-item',
  ])
})

test('tells on each listed Work Item whether the caller may change it', async () => {
  /** Lists one page and returns each Work Item's edit right by ID. */
  const listEditRights = async () => {
    const response = await app.request('/api/work-items?limit=50', {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    return body.workItems.map((workItem: { viewerCanEdit: unknown }) => workItem.viewerCanEdit)
  }

  configureFakeProjectClients(true, { teamIssueCount: 2 })
  const memberRights = await listEditRights()
  expect(memberRights.length).toBeGreaterThan(0)
  expect(memberRights.every((right: unknown) => right === true)).toBe(true)

  resetTestApp()
  configureFakeProjectClients(true, { teamIssueCount: 2, role: 'viewer', workspaceRole: 'member' })
  const viewerRights = await listEditRights()
  expect(viewerRights.length).toBeGreaterThan(0)
  expect(viewerRights.every((right: unknown) => right === false)).toBe(true)

  resetTestApp()
  configureFakeProjectClients(true, { teamIssueCount: 2, workspaceRole: 'guest' })
  const guestRights = await listEditRights()
  expect(guestRights.length).toBeGreaterThan(0)
  expect(guestRights.every((right: unknown) => right === false)).toBe(true)
})
