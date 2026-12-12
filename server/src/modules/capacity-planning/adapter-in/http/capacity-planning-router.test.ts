import { describe, expect, spyOn, test } from 'bun:test'
import type { MutationAuditContext } from '../../../audit'
import {
  CapacityPlanningError,
  CapacityPlanningService,
  createDefaultWorkingSchedule,
  InMemoryCapacityPlanningRepository,
  type CapacityPlanningDataSource,
} from '../../capacity-planning'
import { InMemoryMemberTimeOffRepository, MemberTimeOffService } from '../../member-time-off'
import { CalendarTimeOffRefresher } from '../../calendar-time-off-reading'
import {
  GoogleCalendarConnectionService,
  GoogleCalendarTimeOffReader,
  InMemoryGoogleCalendarCredentialRepository,
  type GoogleCalendarApi,
} from '../../google-calendar-connection'
import { createLocalCalendarCredentialCipher } from '../../adapter-out/kms/calendar-credential-cipher'
import {
  createCapacityPlanningRouter,
  type CapacityPlanningRouterDependencies,
} from './capacity-planning-router'

/** Minimal principal used by the capacity-planning router tests. */
type TestPrincipal = {
  /** Canonical Workspace identifier. */
  directoryId: string
  /** Canonical Workspace member key. */
  userKey: string
}

const principal: TestPrincipal = { directoryId: 'workspace-1', userKey: 'member-1' }

const auditContext: MutationAuditContext = {
  workspaceId: 'workspace-1',
  actor: { id: 'actor-1', kind: 'user' },
  source: { kind: 'api' },
  idempotencyKeyHash: 'hash-1',
  requestFingerprint: 'fingerprint-1',
  correlationId: 'correlation-1',
  occurredAt: '2026-08-02T12:00:00.000Z',
}

const emptyDataSource: CapacityPlanningDataSource = {
  listTimeEntries: async () => [],
  listEstimates: async () => [],
}

/** Creates a router with deterministic authentication and an in-memory service. */
function createFixture(options: { allowManager?: boolean; canViewConfidential?: boolean; deniedProjectIds?: string[]; memberEmail?: string; membershipReadsBeforeEnd?: number; google?: boolean; webOrigin?: string } = {}) {
  let membershipReads = 0
  const calls: string[] = []
  const timeOffRepository = new InMemoryMemberTimeOffRepository()
  const googleConfig = {
    clientId: 'client.apps.googleusercontent.com',
    clientSecret: 'secret-value',
    redirectUri: 'https://app.example.com/api/public/calendar-time-off/google/callback',
    workspaceId: principal.directoryId,
  }
  const googlePorts = {
    config: { read: async () => options.google ? googleConfig : undefined },
    repository: new InMemoryGoogleCalendarCredentialRepository(timeOffRepository),
    cipher: createLocalCalendarCredentialCipher(new Uint8Array(32).fill(7)),
    api: {
      authorizationUrl: (_config, input) => `https://accounts.example/auth?state=${input.state}&challenge=${input.codeChallenge}`,
      exchangeCode: async (_config, input) => {
        calls.push(`exchange:${input.code}`)
        return { refreshToken: 'refresh-1', accessToken: 'access-1' }
      },
      refreshAccessToken: async (_config, refreshToken) => {
        calls.push(`refresh:${refreshToken}`)
        return { accessToken: 'access-2', expiresInSeconds: 3600 }
      },
      readAccountName: async () => 'member-1@gmail.com',
      listEvents: async () => [{ id: 'g1', summary: '休暇', start: { date: '2026-08-06' }, end: { date: '2026-08-07' } }],
      revoke: async (token) => {
        calls.push(`revoke:${token}`)
      },
    } satisfies GoogleCalendarApi,
  }
  const repository = new InMemoryCapacityPlanningRepository()
  const timeOff = new MemberTimeOffService(timeOffRepository)
  const service = new CapacityPlanningService(
    repository,
    emptyDataSource,
    { now: () => new Date('2026-08-02T12:00:00.000Z'), createId: () => 'capacity-id-1', timeOff },
  )
  const dependencies: CapacityPlanningRouterDependencies<TestPrincipal> = {
    readBearerAccessToken: (context) => context.req.header('Authorization')?.replace(/^Bearer\s+/u, ''),
    authenticate: async (accessToken) => {
      calls.push(`authenticate:${accessToken}`)
      return principal
    },
    requireTeamPermission: async (_value, teamId, minimum) => {
      calls.push(`permission:${teamId}:${minimum}`)
      if (minimum === 'manager' && options.allowManager === false) {
        throw new CapacityPlanningError(403, 'PermissionDenied', 'manager required')
      }
      return {}
    },
    listWorkloadTeams: async () => {
      calls.push('teams')
      return [{ teamId: 'team-1', name: 'Team 1', permission: {} }]
    },
    getWorkloadVisibility: async () => ({ canViewConfidential: options.canViewConfidential ?? false }),
    verifyMember: async () => undefined,
    canManageMember: async (_value, _teamId, memberId) => memberId === principal.userKey,
    canManageTeam: async (_value, teamId) => {
      calls.push(`manageTeam:${teamId}`)
      return options.allowManager !== false
    },
    createAuditContext: () => auditContext,
    verifyProject: async (_value, teamId, projectId, minimum) => {
      calls.push(`project:${teamId}:${projectId}:${minimum}`)
      if (options.deniedProjectIds?.includes(projectId)) {
        throw new CapacityPlanningError(403, 'ProjectPermissionDenied', 'project manager required')
      }
    },
    verifyWorkItem: async () => undefined,
    getCapacityPlanning: () => service,
    getMemberTimeOff: () => timeOff,
    getCalendarTimeOffRefresher: () => new CalendarTimeOffRefresher([{
      source: 'outlook-calendar',
      read: async (_workspaceId, member) => {
        calls.push(`read:${member.memberId}:${member.email}`)
        return {
          status: 'connected',
          accountName: member.email,
          entries: [{ id: 'event-9', source: 'outlook-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-05', toDate: '2026-08-05' } }],
        }
      },
    }, new GoogleCalendarTimeOffReader(googlePorts)], timeOff),
    getGoogleCalendarConnection: () => new GoogleCalendarConnectionService({ ...googlePorts, timeOff }),
    readMemberEmail: async () => {
      membershipReads += 1
      if (options.membershipReadsBeforeEnd !== undefined && membershipReads > options.membershipReadsBeforeEnd) return undefined
      return 'memberEmail' in options ? options.memberEmail : 'member-1@example.com'
    },
    readActiveMemberCondition: async () => {
      membershipReads += 1
      if (options.membershipReadsBeforeEnd !== undefined && membershipReads > options.membershipReadsBeforeEnd) return undefined
      return ('memberEmail' in options ? options.memberEmail : 'member-1@example.com') === undefined ? undefined : {}
    },
    readWorkspaceCalendar: async () => ({ timeZone: 'Asia/Tokyo', workingWeekdays: ['monday', 'tuesday'], holidays: ['2026-08-04'] }),
    readWeekStartDay: async () => 0,
    readJson: async (request) => await request.json(),
    readGoogleCalendarCallbackWebOrigin: () => options.webOrigin,
    mapError: (context, error) => context.json({
      code: error instanceof CapacityPlanningError ? error.code : 'mapped',
    }, 503),
  }
  return { calls, googlePorts, repository, router: createCapacityPlanningRouter(dependencies), service, timeOff }
}

/** Creates one resource request through the service so routes can change it. */
async function seedRequest(
  service: CapacityPlanningService,
  overrides: { confidential?: boolean; projectId?: string } = {},
) {
  return await service.createRequest({
    workspaceId: principal.directoryId,
    teamId: 'team-1',
    ...(overrides.projectId ? { projectId: overrides.projectId } : {}),
    title: 'Launch support',
    skillIds: [],
    fromDate: '2026-08-03',
    toDate: '2026-08-07',
    requestedMinutes: 480,
    confidential: overrides.confidential ?? false,
    expectedTeamRevision: 0,
    actorMemberId: principal.userKey,
  })
}

describe('createCapacityPlanningRouter', () => {
  test('requires a bearer token and applies viewer permission to workload reads', async () => {
    const { calls, router } = createFixture()
    const unauthorized = await router.request('/api/teams/team-1/workload?from=2026-08-03&to=2026-08-03&granularity=day')
    const authorized = await router.request('/api/teams/team-1/workload?from=2026-08-03&to=2026-08-03&granularity=day', {
      headers: { Authorization: 'Bearer workload-token' },
    })

    expect(unauthorized.status).toBe(401)
    expect(authorized.status).toBe(200)
    expect(await authorized.json()).toMatchObject({ viewer: { memberId: 'member-1', canManage: true } })
    expect(calls).toEqual(['authenticate:workload-token', 'permission:team-1:viewer', 'manageTeam:team-1'])
  })

  test('reads the Workspace workload over the Teams the caller may view', async () => {
    const { calls, router } = createFixture()
    const unauthorized = await router.request('/api/workload?from=2026-08-03&to=2026-08-03&granularity=day')
    const response = await router.request('/api/workload?from=2026-08-03&to=2026-08-03&granularity=day', {
      headers: { Authorization: 'Bearer workload-token' },
    })

    expect(unauthorized.status).toBe(401)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ teams: [{ teamId: 'team-1', name: 'Team 1' }], members: [] })
    expect(calls).toEqual(['authenticate:workload-token', 'teams'])
  })

  test('requires manager permission for resource requests', async () => {
    const { calls, router } = createFixture()
    const response = await router.request('/api/teams/team-1/workload/requests', {
      method: 'POST',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Launch support',
        skillIds: ['support'],
        fromDate: '2026-08-03',
        toDate: '2026-08-07',
        requestedMinutes: 480,
        confidential: false,
        expectedTeamRevision: 0,
      }),
    })

    expect(response.status).toBe(201)
    expect(calls).toEqual(['authenticate:workload-token', 'permission:team-1:manager'])
  })

  test('rejects an assignment to another member before calling the service', async () => {
    const { calls, router } = createFixture()
    const response = await router.request('/api/teams/team-1/workload/assignments', {
      method: 'POST',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'member-2' }),
    })

    expect(response.status).toBe(503)
    expect(calls).toEqual(['authenticate:workload-token', 'permission:team-1:manager'])
  })

  test('saves an inheriting profile and reads it with the Workspace calendar', async () => {
    const { router } = createFixture()
    const save = (calendarSource: unknown) => router.request('/api/teams/team-1/workload/profiles/member-1', {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        skills: [],
        calendarSource,
        timeZone: 'UTC',
        schedule: createDefaultWorkingSchedule(),
        holidays: [],
        expectedRevision: 0,
        expectedTeamRevision: 0,
      }),
    })

    expect((await save('team')).status).toBe(503)
    const saved = await save('workspace')
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ profile: { calendarSource: 'workspace' } })

    const read = await router.request('/api/teams/team-1/workload?from=2026-08-03&to=2026-08-05&granularity=day', {
      headers: { Authorization: 'Bearer token-1' },
    })
    const snapshot: unknown = await read.json()
    expect(snapshot).toMatchObject({
      members: [{
        calendarSource: 'workspace',
        // Monday works, the Workspace holiday on Tuesday, Wednesday is not a Workspace working day.
        cells: [{ capacityMinutes: 480 }, { capacityMinutes: 0 }, { capacityMinutes: 0 }],
      }],
    })
  })

  test('buckets weekly workload by the Workspace week start day', async () => {
    const { router } = createFixture()
    const saved = await router.request('/api/teams/team-1/workload/profiles/member-1', {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        skills: [],
        calendarSource: 'workspace',
        timeZone: 'UTC',
        schedule: createDefaultWorkingSchedule(),
        holidays: [],
        expectedRevision: 0,
        expectedTeamRevision: 0,
      }),
    })
    expect(saved.status).toBe(200)

    const read = await router.request('/api/teams/team-1/workload?from=2026-08-02&to=2026-08-15&granularity=week', {
      headers: { Authorization: 'Bearer token-1' },
    })
    expect(await read.json()).toMatchObject({
      members: [{
        cells: [
          { fromDate: '2026-08-02', toDate: '2026-08-08' },
          { fromDate: '2026-08-09', toDate: '2026-08-15' },
        ],
      }],
    })
  })

  test('lets a Project manager change and cancel a resource request', async () => {
    const { calls, router, service } = createFixture()
    const request = await seedRequest(service, { projectId: 'project-1' })
    calls.length = 0
    const changed = await router.request(`/api/teams/team-1/workload/requests/${request.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Launch hardening', requestedMinutes: 960, expectedRevision: 1, expectedTeamRevision: 1 }),
    })
    const canceled = await router.request(`/api/teams/team-1/workload/requests/${request.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled', expectedRevision: 2, expectedTeamRevision: 2 }),
    })

    expect(changed.status).toBe(200)
    expect(await changed.json()).toMatchObject({ request: { title: 'Launch hardening', requestedMinutes: 960 } })
    expect(canceled.status).toBe(200)
    expect(await canceled.json()).toMatchObject({ request: { status: 'canceled', revision: 3 } })
    expect(calls.slice(0, 3)).toEqual([
      'authenticate:workload-token',
      'permission:team-1:manager',
      'project:team-1:project-1:manager',
    ])
  })

  test('checks the Project of every assignment before canceling them with a Team-wide request', async () => {
    const { calls, router, service } = createFixture({ deniedProjectIds: ['project-b'] })
    const request = await seedRequest(service)
    await service.saveMemberProfile({
      workspaceId: principal.directoryId, teamId: 'team-1', memberId: 'member-2', skills: [], timeZone: 'UTC',
      schedule: createDefaultWorkingSchedule(), holidays: [], expectedRevision: 0, expectedTeamRevision: 1, actorMemberId: 'member-2',
    })
    await service.createAssignment({
      workspaceId: principal.directoryId, teamId: 'team-1', requestId: request.id, projectId: 'project-b', memberId: 'member-2',
      skillIds: [], fromDate: '2026-08-03', toDate: '2026-08-03', allocationMinutes: 60, plannedEffortMinutes: 60,
      confidential: false, status: 'tentative', expectedTeamRevision: 2, actorMemberId: principal.userKey,
    })
    const current = await service.getRequest(principal.directoryId, 'team-1', request.id)
    calls.length = 0
    const response = await router.request(`/api/teams/team-1/workload/requests/${request.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled', cancelAssignments: true, expectedRevision: current.revision, expectedTeamRevision: 3 }),
    })

    expect(await response.json()).toEqual({ code: 'ProjectPermissionDenied' })
    expect(calls).toContain('project:team-1:project-b:manager')
    expect((await service.listActiveRequestAssignments(principal.directoryId, 'team-1', request.id)).assignments).toHaveLength(1)
    expect((await service.getRequest(principal.directoryId, 'team-1', request.id)).status).not.toBe('canceled')
  })

  test('refuses a cascading cancel whose assignment checks were read at another plan revision', async () => {
    const { calls, router, service } = createFixture({ deniedProjectIds: ['project-b'] })
    const request = await seedRequest(service)
    await service.saveMemberProfile({
      workspaceId: principal.directoryId, teamId: 'team-1', memberId: 'member-2', skills: [], timeZone: 'UTC',
      schedule: createDefaultWorkingSchedule(), holidays: [], expectedRevision: 0, expectedTeamRevision: 1, actorMemberId: 'member-2',
    })
    await service.createAssignment({
      workspaceId: principal.directoryId, teamId: 'team-1', requestId: request.id, projectId: 'project-b', memberId: 'member-2',
      skillIds: [], fromDate: '2026-08-03', toDate: '2026-08-03', allocationMinutes: 60, plannedEffortMinutes: 60,
      confidential: false, status: 'tentative', expectedTeamRevision: 2, actorMemberId: principal.userKey,
    })
    const current = await service.getRequest(principal.directoryId, 'team-1', request.id)
    calls.length = 0
    // The plan is at revision 3 but the client read revision 2, so the checks of the assignments
    // read now would not cover the plan the client meant; the route stops before checking them.
    const response = await router.request(`/api/teams/team-1/workload/requests/${request.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled', cancelAssignments: true, expectedRevision: current.revision, expectedTeamRevision: 2 }),
    })

    expect(await response.json()).toEqual({ code: 'CapacityPlanningRevisionConflict' })
    expect(calls).not.toContain('project:team-1:project-b:manager')
    expect((await service.getRequest(principal.directoryId, 'team-1', request.id)).status).not.toBe('canceled')
  })

  test('rejects a resource request change from a non-manager or an unsupported status', async () => {
    const { router, service } = createFixture({ allowManager: false })
    const request = await seedRequest(service)
    const denied = await router.request(`/api/teams/team-1/workload/requests/${request.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled', expectedRevision: 1, expectedTeamRevision: 1 }),
    })
    const manager = createFixture()
    const managed = await seedRequest(manager.service)
    const invalid = await manager.router.request(`/api/teams/team-1/workload/requests/${managed.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'filled', expectedRevision: 1, expectedTeamRevision: 1 }),
    })

    expect(await denied.json()).toEqual({ code: 'PermissionDenied' })
    expect(await invalid.json()).toEqual({ code: 'InvalidRequest' })
    expect((await manager.service.getRequest(principal.directoryId, 'team-1', managed.id)).status).toBe('open')
  })

  test('hides a confidential resource request from a manager who cannot view confidential work', async () => {
    const hidden = createFixture({ canViewConfidential: false })
    const hiddenRequest = await seedRequest(hidden.service, { confidential: true })
    const response = await hidden.router.request(`/api/teams/team-1/workload/requests/${hiddenRequest.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled', expectedRevision: 1, expectedTeamRevision: 1 }),
    })
    const visible = createFixture({ canViewConfidential: true })
    const visibleRequest = await seedRequest(visible.service, { confidential: true })
    const allowed = await visible.router.request(`/api/teams/team-1/workload/requests/${visibleRequest.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer workload-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled', expectedRevision: 1, expectedTeamRevision: 1 }),
    })

    expect(await response.json()).toEqual({ code: 'ResourceRequestNotFound' })
    expect((await hidden.service.getRequest(principal.directoryId, 'team-1', hiddenRequest.id)).status).toBe('open')
    expect(allowed.status).toBe(200)
  })

  test('lets a member read and exclude only their own calendar time off', async () => {
    const { router, timeOff } = createFixture()
    await timeOff.replaceSource(principal.directoryId, principal.userKey, 'outlook-calendar', {
      status: 'connected',
      accountName: 'member-1@example.com',
      entries: [{ id: 'event-1', source: 'outlook-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
    })
    await timeOff.replaceSource(principal.directoryId, 'member-2', 'outlook-calendar', {
      status: 'connected',
      entries: [{ id: 'event-2', source: 'outlook-calendar', title: '休暇', detectedBy: 'keyword', span: { kind: 'all-day', fromDate: '2026-08-03', toDate: '2026-08-03' } }],
    })
    const headers = { Authorization: 'Bearer token' }

    const mine = await router.request('/api/me/calendar-time-off', { headers })
    const body = await mine.json()
    const other = await router.request('/api/me/calendar-time-off/entries/event-2', {
      method: 'PATCH', headers, body: JSON.stringify({ excluded: true, expectedRevision: body.revision }),
    })
    const excluded = await router.request('/api/me/calendar-time-off/entries/event-1', {
      method: 'PATCH', headers, body: JSON.stringify({ excluded: true, expectedRevision: body.revision }),
    })
    const stale = await router.request('/api/me/calendar-time-off/entries/event-1', {
      method: 'PATCH', headers, body: JSON.stringify({ excluded: false, expectedRevision: body.revision }),
    })

    expect(mine.status).toBe(200)
    expect(body.connections).toEqual([
      { source: 'outlook-calendar', mode: 'organization', status: 'connected', readAt: expect.any(String), accountName: 'member-1@example.com' },
      { source: 'google-calendar', mode: 'member', status: 'not-connected' },
    ])
    expect(body.entries).toEqual([expect.objectContaining({ id: 'event-1', title: '休暇', excluded: false })])
    expect(await other.json()).toEqual({ code: 'CalendarTimeOffNotFound' })
    expect((await excluded.json()).entries[0].excluded).toBe(true)
    expect(await stale.json()).toEqual({ code: 'CalendarTimeOffRevisionConflict' })
  })

  test('reads the member\'s calendars now, once a minute at most', async () => {
    const { calls, router } = createFixture()
    const headers = { Authorization: 'Bearer token' }

    const first = await router.request('/api/me/calendar-time-off/refresh', { method: 'POST', headers })
    const again = await router.request('/api/me/calendar-time-off/refresh', { method: 'POST', headers })

    expect(first.status).toBe(200)
    expect((await first.json()).entries).toEqual([expect.objectContaining({ title: '休暇', source: 'outlook-calendar' })])
    expect(await again.json()).toEqual({ code: 'CalendarTimeOffRefreshTooSoon' })
    expect(calls.filter((call) => call.startsWith('read:'))).toEqual([`read:${principal.userKey}:member-1@example.com`])
  })

  test('refuses to read calendars without an active membership', async () => {
    const { calls, router } = createFixture({ memberEmail: undefined })

    const response = await router.request('/api/me/calendar-time-off/refresh', { method: 'POST', headers: { Authorization: 'Bearer token' } })

    expect(await response.json()).toEqual({ code: 'WorkspaceMembershipRequired' })
    expect(calls.some((call) => call.startsWith('read:'))).toBe(false)
  })

  test('does not read or store the new Google Calendar once the membership ends during the connection', async () => {
    // The first membership read admits the request; access ends before the calendar read.
    const { calls, googlePorts, router } = createFixture({ google: true, membershipReadsBeforeEnd: 2 })
    const headers = { Authorization: 'Bearer token' }
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''

    const response = await router.request('/api/me/calendar-time-off/google/connection', {
      method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }),
    })

    expect(await response.json()).toEqual({ code: 'GoogleCalendarConnectionForbidden' })
    expect((await googlePorts.repository.get(principal.directoryId, principal.userKey)).credential).toBeUndefined()
    expect(calls).toContain('exchange:code-1')
    expect(calls).toContain('revoke:refresh-1')
    expect(calls.some((call) => call.startsWith('refresh:'))).toBe(false)
  })

  test('answers that the Google Calendar is connected when its first read cannot be stored', async () => {
    const { router, timeOff } = createFixture({ google: true })
    const headers = { Authorization: 'Bearer token' }
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''
    const replace = spyOn(timeOff, 'replaceSource').mockRejectedValue(new Error('unavailable'))
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    let connected: Response
    try {
      connected = await router.request('/api/me/calendar-time-off/google/connection', {
        method: 'POST', headers: { ...headers, 'X-Correlation-Id': 'correlation-7' }, body: JSON.stringify({ state, code: 'code-1' }),
      })
      expect(warn.mock.calls.map((call) => String(call[0])).some((line) => line.includes('"correlationId":"correlation-7"'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    replace.mockRestore()
    const failed = { source: 'google-calendar', mode: 'member', status: 'failed', accountName: 'member-1@gmail.com', connectable: true }

    expect(connected.status).toBe(200)
    expect((await connected.json()).connections[1]).toEqual(failed)
    // A later read of the member's calendars still shows the connected account, until a read is stored.
    expect((await (await router.request('/api/me/calendar-time-off', { headers })).json()).connections[1]).toEqual(failed)
    await router.request('/api/me/calendar-time-off/google/connection', { method: 'DELETE', headers })
    expect((await (await router.request('/api/me/calendar-time-off', { headers })).json()).connections[1]).toEqual({
      source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true,
    })
  })

  test('does not show the account just connected as failed when another tab disconnected it before the answer', async () => {
    const { googlePorts, router, timeOff } = createFixture({ google: true })
    const headers = { Authorization: 'Bearer token' }
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''
    const get = googlePorts.repository.get.bind(googlePorts.repository)
    let unreadable = false
    const reads = spyOn(googlePorts.repository, 'get').mockImplementation(async (workspaceId: string, memberId: string) => {
      if (unreadable) throw new Error('unavailable')
      return await get(workspaceId, memberId)
    })
    // The first read is not stored; meanwhile another tab disconnects, and then the connection cannot
    // be read again for the answer.
    const replace = spyOn(timeOff, 'replaceSource').mockImplementation(async () => {
      await router.request('/api/me/calendar-time-off/google/connection', { method: 'DELETE', headers })
      unreadable = true
      throw new Error('unavailable')
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    let connected: Response
    try {
      connected = await router.request('/api/me/calendar-time-off/google/connection', { method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }) })
    } finally {
      warn.mockRestore()
      replace.mockRestore()
      reads.mockRestore()
    }

    expect(connected.status).toBe(200)
    expect((await connected.json()).connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true })
  })

  test('uses the disconnect already in the time off read for the answer when the time off cannot be read again', async () => {
    const { googlePorts, router, timeOff } = createFixture({ google: true })
    const headers = { Authorization: 'Bearer token' }
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''
    const get = googlePorts.repository.get.bind(googlePorts.repository)
    let unreadable = false
    const reads = spyOn(googlePorts.repository, 'get').mockImplementation(async (workspaceId: string, memberId: string) => {
      if (unreadable) throw new Error('unavailable')
      return await get(workspaceId, memberId)
    })
    const replace = spyOn(timeOff, 'replaceSource').mockImplementation(async () => {
      await router.request('/api/me/calendar-time-off/google/connection', { method: 'DELETE', headers })
      unreadable = true
      throw new Error('unavailable')
    })
    // Only the time off read with the answer is readable; reading it again fails.
    const fence = spyOn(timeOff, 'readForgottenGeneration').mockRejectedValue(new Error('unavailable'))
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    let connected: Response
    try {
      connected = await router.request('/api/me/calendar-time-off/google/connection', { method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }) })
    } finally {
      warn.mockRestore()
      fence.mockRestore()
      replace.mockRestore()
      reads.mockRestore()
    }

    expect(connected.status).toBe(200)
    expect((await connected.json()).connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true })
    expect(fence).not.toHaveBeenCalled()
  })

  test('shows the connected account in the time-off answers that do not read the calendar', async () => {
    const { googlePorts, router, timeOff } = createFixture({ google: true })
    const headers = { Authorization: 'Bearer token' }
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''
    const replace = spyOn(timeOff, 'replaceSource').mockRejectedValue(new Error('unavailable'))
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    // Every spy is restored even when an expectation fails, so later tests see the real console.
    try {
      try {
        await router.request('/api/me/calendar-time-off/google/connection', { method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }) })
      } finally {
        replace.mockRestore()
      }
      const failed = { source: 'google-calendar', mode: 'member', status: 'failed', accountName: 'member-1@gmail.com' }

      const outlook = await (await router.request('/api/me/availability-outlook?weekStart=2026-08-03', { headers })).json()
      expect(outlook.connections[1]).toEqual(failed)

      // When the connection cannot be read for the answer, the stored state is answered.
      const get = spyOn(googlePorts.repository, 'get').mockRejectedValue(new Error('unavailable'))
      try {
        const mine = await (await router.request('/api/me/calendar-time-off', { headers: { ...headers, 'X-Correlation-Id': 'request-7' } })).json()
        expect(mine.connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true })
      } finally {
        get.mockRestore()
      }
      expect(warn).toHaveBeenCalledWith(JSON.stringify({
        message: 'The Google Calendar connection could not be read for the answer.',
        correlationId: 'request-7',
        error: 'Error',
      }))
    } finally {
      warn.mockRestore()
    }
  })

  test('answers that the Google Calendar is connected when its first read is skipped without an error', async () => {
    const { googlePorts, router } = createFixture({ google: true })
    const headers = { Authorization: 'Bearer token' }
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''
    const read = googlePorts.config.read
    let completed = false
    // The secret can be read to complete the connection, but not for the first read after it.
    spyOn(googlePorts.config, 'read').mockImplementation(async () => {
      if (completed) throw new Error('secret unavailable')
      completed = true
      return await read()
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

    let connected: Response
    try {
      connected = await router.request('/api/me/calendar-time-off/google/connection', {
        method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }),
      })
    } finally {
      warn.mockRestore()
    }

    expect(connected.status).toBe(200)
    expect((await connected.json()).connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'failed', accountName: 'member-1@gmail.com' })
  })

  test('connects a member\'s Google Calendar once per started connection and disconnects it', async () => {
    const { calls, router } = createFixture({ google: true })
    const headers = { Authorization: 'Bearer token' }

    const before = await (await router.request('/api/me/calendar-time-off', { headers })).json()
    const started = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const state = new URL((await started.json()).authorizationUrl).searchParams.get('state') ?? ''
    const callback = await router.request(`/api/public/calendar-time-off/google/callback?state=${encodeURIComponent(state)}&code=code-1`)
    const wrong = await router.request('/api/me/calendar-time-off/google/connection', {
      method: 'POST', headers, body: JSON.stringify({ state: 'other', code: 'code-1' }),
    })
    const connected = await router.request('/api/me/calendar-time-off/google/connection', {
      method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }),
    })
    const replayed = await router.request('/api/me/calendar-time-off/google/connection', {
      method: 'POST', headers, body: JSON.stringify({ state, code: 'code-1' }),
    })
    const connectedBody = await connected.json()
    const disconnected = await router.request('/api/me/calendar-time-off/google/connection', { method: 'DELETE', headers })

    expect(before.connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true })
    expect(started.headers.get('cache-control')).toBe('no-store')
    expect(callback.status).toBe(303)
    expect(callback.headers.get('location')).toBe(`/settings/calendar-time-off/google-callback#${new URLSearchParams({ state, code: 'code-1' }).toString()}`)
    expect(await wrong.json()).toEqual({ code: 'GoogleCalendarConnectionExpired' })
    expect(connectedBody.connections[1]).toEqual({
      source: 'google-calendar', mode: 'member', status: 'connected', readAt: expect.any(String), accountName: 'member-1@gmail.com', connectable: true,
    })
    expect(connectedBody.entries).toEqual([expect.objectContaining({ source: 'google-calendar', title: '休暇' })])
    expect(await replayed.json()).toEqual({ code: 'GoogleCalendarConnectionExpired' })
    expect((await disconnected.json()).connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true })
    // Connecting reads only the new calendar; the Outlook reader is not called.
    expect(calls.filter((call) => /^(exchange|refresh|revoke|read):/u.test(call))).toEqual(['exchange:code-1', 'refresh:refresh-1', 'revoke:refresh-1'])
  })

  test('hands Google\'s callback to the configured Web origin when the API has its own origin', async () => {
    const { router } = createFixture({ google: true, webOrigin: 'http://localhost:5173' })

    const callback = await router.request('/api/public/calendar-time-off/google/callback?state=s1&code=c1')

    expect(callback.headers.get('location')).toBe('http://localhost:5173/settings/calendar-time-off/google-callback#state=s1&code=c1')
  })

  test('hands a cancelled or malformed Google callback to the Web app without a code', async () => {
    const { router } = createFixture({ google: true })

    const cancelled = await router.request('/api/public/calendar-time-off/google/callback?state=s1&error=access_denied')
    const malformed = await router.request('/api/public/calendar-time-off/google/callback?code=c1')

    expect(cancelled.headers.get('location')).toBe('/settings/calendar-time-off/google-callback#state=s1&cancelled=true')
    expect(malformed.headers.get('location')).toBe('/settings/calendar-time-off/google-callback#error=invalid-callback')
  })

  test('refuses to start a Google connection when the Workspace has no OAuth client', async () => {
    const { router } = createFixture()
    const headers = { Authorization: 'Bearer token' }

    const response = await router.request('/api/me/calendar-time-off/google/authorization', { method: 'POST', headers })
    const mine = await (await router.request('/api/me/calendar-time-off', { headers })).json()

    expect(await response.json()).toEqual({ code: 'GoogleCalendarNotConfigured' })
    expect(mine.connections[1]).toEqual({ source: 'google-calendar', mode: 'member', status: 'not-connected' })
  })

  test('reads next week\'s availability outlook in the Workspace calendar by default', async () => {
    const { router, timeOff } = createFixture()
    await timeOff.replaceSource(principal.directoryId, principal.userKey, 'google-calendar', {
      status: 'connected',
      entries: [{ id: 'half', source: 'google-calendar', title: '午前休', detectedBy: 'out-of-office', span: { kind: 'timed', startAt: '2026-08-10T00:00:00.000Z', endAt: '2026-08-10T04:00:00.000Z' } }],
    })
    const headers = { Authorization: 'Bearer token' }

    const response = await router.request('/api/me/availability-outlook?weekStart=2026-08-09', { headers })
    const outlook = await response.json()

    // The Workspace works Monday and Tuesday; the member has no profile, so eight-hour days apply.
    expect(outlook).toMatchObject({ weekStart: '2026-08-09', weekEnd: '2026-08-15', scheduledMinutes: 960, timeOffMinutes: 240, availableMinutes: 720 })
    expect(outlook.connections[1]).toMatchObject({ source: 'google-calendar', status: 'connected' })
    const defaulted = await router.request('/api/me/availability-outlook', { headers })
    expect(defaulted.status).toBe(200)
    expect((await defaulted.json()).days).toHaveLength(7)
  })

})
