import { describe, expect, spyOn, test } from 'bun:test'
import type { OwnWorkItemAction } from '../../application/use-cases/derive-time-entry-candidates'
import { createTimeTrackingRouter } from './time-tracking-router'
import {
  InMemoryTimeTrackingRepository,
  TimeTrackingError,
  TimeTrackingService,
  type TimeTrackingIdempotencyPort,
} from '../../time-tracking'

/** Converts a domain status to the HTTP status values accepted by Hono. */
function toTimeTrackingHttpStatus(status: number): 400 | 403 | 404 | 409 | 500 {
  switch (status) {
    case 400:
    case 403:
    case 404:
    case 409:
    case 500:
      return status
    default:
      return 500
  }
}

/**
 * Creates an in-memory idempotency receipt store that replays a completed key with the same
 * fingerprint.
 *
 * @returns Receipt store.
 */
function createIdempotencyStore(): TimeTrackingIdempotencyPort {
  const receipts = new Map<string, { fingerprint: string; response?: unknown }>()
  return {
    async reserveIdempotency(request) {
      const key = `${request.credentialId}\0${request.idempotencyKey}`
      const receipt = receipts.get(key)
      if (!receipt) {
        receipts.set(key, { fingerprint: request.requestFingerprint })
        return { status: 'reserved', reservationId: key }
      }
      if (receipt.fingerprint !== request.requestFingerprint) {
        throw new TimeTrackingError(409, 'IdempotencyKeyConflict', 'The key was used with another request.')
      }
      return receipt.response === undefined ? { status: 'in-progress' } : { status: 'replay', response: receipt.response }
    },
    async completeIdempotency(request) {
      receipts.set(request.reservationId, { fingerprint: request.requestFingerprint, response: request.response })
    },
    async releaseIdempotency(request) {
      receipts.delete(request.reservationId)
    },
  }
}

/** Creates an isolated HTTP router fixture with deterministic authentication and storage. */
function createFixture(
  canManageRates = false,
  idempotency?: TimeTrackingIdempotencyPort,
  ownActions: { actions: OwnWorkItemAction[]; complete: boolean } = { actions: [], complete: true },
  unrecordableWorkItemIds: ReadonlySet<string> = new Set(),
  unlistedTeamIds: ReadonlySet<string> = new Set(),
  accessibleProjectIds: ReadonlySet<string> | undefined = undefined,
) {
  const service = new TimeTrackingService(new InMemoryTimeTrackingRepository(), {
    now: () => new Date('2026-08-02T12:00:00.000Z'),
    createId: (() => {
      let id = 0
      return () => `id-${++id}`
    })(),
    ...(idempotency ? { idempotency } : {}),
  })
  const router = createTimeTrackingRouter({
    readBearerAccessToken: (context) => context.req.header('Authorization')?.replace(/^Bearer\s+/u, ''),
    authenticate: async () => ({ directoryId: 'workspace-1', userKey: 'member-1' }),
    requireWrite: () => {},
    requireTeamPermission: async () => {},
    // Teams in `unlistedTeamIds` belong to the Workspace but are never permitted to the caller here.
    listTimeTrackingTeams: async () => [{ teamId: 'team-1', name: 'Team 1' }],
    canManageRates: async () => canManageRates,
    canManageWholeTeam: async () => canManageRates,
    canManageWorkspacePeriods: async () => false,
    listWorkspaceTeams: async () => [{ teamId: 'team-1', name: 'Team 1' }, ...[...unlistedTeamIds].map((teamId) => ({ teamId, name: teamId }))],
    getAccessibleProjectIds: async () => accessibleProjectIds,
    getManagedProjectIds: async () => undefined,
    verifyProject: async () => {},
    verifyWorkItem: async (_principal, _teamId, workItemId) => {
      if (unrecordableWorkItemIds.has(workItemId)) throw new TimeTrackingError(404, 'WorkItemNotFound', 'Not found.')
      if (workItemId === 'work-item-throttled') throw new TimeTrackingError(503, 'WorkItemReadUnavailable', 'Try again.')
      return undefined
    },
    createAuthorizationConditionChecks: () => [],
    isWorkItemUnavailable: (error) => error instanceof TimeTrackingError && error.status === 404,
    listOwnWorkItemActions: async () => ownActions,
    getTimeTracking: () => service,
    readJson: async (request) => await request.json(),
    mapError: (context, error) => {
      if (error instanceof TimeTrackingError) {
        return context.json({ code: error.code, message: error.message }, toTimeTrackingHttpStatus(error.status))
      }
      throw error
    },
  })
  return { router, service }
}

describe('createTimeTrackingRouter', () => {
  test('suggests time for Work Items the member acted on, without ones already recorded or out of reach', async () => {
    const { router } = createFixture(false, undefined, {
      complete: true,
      actions: [
        { teamId: 'team-1', workItemId: 'work-item-1', occurredAt: '2026-08-03T09:00:00.000Z', source: 'status' },
        { teamId: 'team-1', workItemId: 'work-item-1', occurredAt: '2026-08-03T10:20:00.000Z', source: 'comment' },
        { teamId: 'team-1', workItemId: 'work-item-2', occurredAt: '2026-08-03T11:00:00.000Z', source: 'comment' },
        { teamId: 'team-1', workItemId: 'work-item-hidden', occurredAt: '2026-08-03T11:00:00.000Z', source: 'status' },
        { teamId: 'team-other', workItemId: 'work-item-3', occurredAt: '2026-08-03T11:00:00.000Z', source: 'status' },
      ],
    }, new Set(['work-item-hidden']))
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workItemId: 'work-item-2',
        startAt: '2026-08-03T13:00:00.000Z',
        endAt: '2026-08-03T14:00:00.000Z',
        billable: false,
        currency: 'USD',
      }),
    })
    expect(created.status).toBe(201)

    const query = new URLSearchParams({ from: '2026-08-03T00:00:00.000Z', to: '2026-08-10T00:00:00.000Z', timeZone: 'UTC' })
    const response = await router.request(`/api/time-tracking/my-candidates?${query.toString()}`, { headers })

    expect(response.status).toBe(200)
    const body = await response.json() as { timeZone: string; complete: boolean; candidates: Array<Record<string, unknown>> }
    expect(body.timeZone).toBe('UTC')
    expect(body.complete).toBe(true)
    expect(body.candidates.map(({ workItemId, date, minutes, sources }) => ({ workItemId, date, minutes, sources }))).toEqual([
      { workItemId: 'work-item-1', date: '2026-08-03', minutes: 90, sources: ['status', 'comment'] },
    ])
  })

  test('counts time recorded in a Team the caller is not permitted here toward the full day', async () => {
    const { router } = createFixture(false, undefined, {
      complete: true,
      actions: [{ teamId: 'team-1', workItemId: 'work-item-1', occurredAt: '2026-08-03T15:00:00.000Z', source: 'status' }],
    }, new Set(), new Set(['team-viewer']))
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-viewer/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({ startAt: '2026-08-03T00:00:00.000Z', endAt: '2026-08-03T08:00:00.000Z', billable: false, currency: 'USD', category: 'meeting' }),
    })
    expect(created.status).toBe(201)

    const query = new URLSearchParams({ from: '2026-08-03T00:00:00.000Z', to: '2026-08-04T00:00:00.000Z', timeZone: 'UTC' })
    const response = await router.request(`/api/time-tracking/my-candidates?${query.toString()}`, { headers })

    expect(response.status).toBe(200)
    expect((await response.json() as { candidates: unknown[] }).candidates).toEqual([])
  })

  test('counts time recorded in a Project the member can no longer read toward the full day', async () => {
    const { router } = createFixture(false, undefined, {
      complete: true,
      actions: [{ teamId: 'team-1', workItemId: 'work-item-1', occurredAt: '2026-08-03T15:00:00.000Z', source: 'status' }],
    }, new Set(), new Set(), new Set())
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: 'project-hidden', startAt: '2026-08-03T00:00:00.000Z', endAt: '2026-08-03T08:00:00.000Z', billable: false, currency: 'USD', category: 'meeting' }),
    })
    expect(created.status).toBe(201)

    const query = new URLSearchParams({ from: '2026-08-03T00:00:00.000Z', to: '2026-08-04T00:00:00.000Z', timeZone: 'UTC' })
    const response = await router.request(`/api/time-tracking/my-candidates?${query.toString()}`, { headers })

    expect(response.status).toBe(200)
    expect((await response.json() as { candidates: unknown[] }).candidates).toEqual([])
  })

  test('counts time recorded earlier on the first local day of a period that starts mid-day', async () => {
    const { router } = createFixture(false, undefined, {
      complete: true,
      actions: [{ teamId: 'team-1', workItemId: 'work-item-1', occurredAt: '2026-08-03T15:00:00.000Z', source: 'status' }],
    })
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workItemId: 'work-item-1',
        startAt: '2026-08-03T09:00:00.000Z',
        endAt: '2026-08-03T10:00:00.000Z',
        billable: false,
        currency: 'USD',
      }),
    })
    expect(created.status).toBe(201)

    const query = new URLSearchParams({ from: '2026-08-03T12:00:00.000Z', to: '2026-08-04T00:00:00.000Z', timeZone: 'UTC' })
    const response = await router.request(`/api/time-tracking/my-candidates?${query.toString()}`, { headers })

    expect(response.status).toBe(200)
    expect((await response.json() as { candidates: unknown[] }).candidates).toEqual([])
  })

  test('counts time recorded at the start of the 25-hour day when daylight saving time ends', async () => {
    // 2026-11-01 in New York runs from 04:00Z to 05:00Z the next day.
    const { router } = createFixture(false, undefined, {
      complete: true,
      actions: [{ teamId: 'team-1', workItemId: 'work-item-1', occurredAt: '2026-11-02T04:59:30.000Z', source: 'status' }],
    })
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workItemId: 'work-item-1', startAt: '2026-11-01T04:00:00.000Z', endAt: '2026-11-01T04:30:00.000Z', billable: false, currency: 'USD' }),
    })
    expect(created.status).toBe(201)

    const query = new URLSearchParams({ from: '2026-11-02T04:59:00.000Z', to: '2026-11-02T05:00:00.000Z', timeZone: 'America/New_York' })
    const response = await router.request(`/api/time-tracking/my-candidates?${query.toString()}`, { headers })

    expect(response.status).toBe(200)
    expect((await response.json() as { candidates: unknown[] }).candidates).toEqual([])
  })

  test('fails instead of hiding a Work Item whose access check could not be read', async () => {
    const { router } = createFixture(false, undefined, {
      complete: true,
      actions: [{ teamId: 'team-1', workItemId: 'work-item-throttled', occurredAt: '2026-08-03T15:00:00.000Z', source: 'status' }],
    })
    const query = new URLSearchParams({ from: '2026-08-03T00:00:00.000Z', to: '2026-08-04T00:00:00.000Z', timeZone: 'UTC' })
    const response = await router.request(`/api/time-tracking/my-candidates?${query.toString()}`, {
      headers: { Authorization: 'Bearer token' },
    })

    // The fixture maps statuses it does not list to 500; the point is that no empty 200 comes back.
    expect(response.status).toBe(500)
  })

  test('rejects a candidate period that is missing, reversed, or longer than 31 days', async () => {
    const { router } = createFixture()
    const headers = { Authorization: 'Bearer token' }
    for (const query of [
      'timeZone=UTC',
      'from=2026-08-10T00:00:00.000Z&to=2026-08-03T00:00:00.000Z',
      'from=2026-08-01T00:00:00.000Z&to=2026-09-02T00:00:00.000Z',
    ]) {
      const response = await router.request(`/api/time-tracking/my-candidates?${query}`, { headers })
      expect(response.status).toBe(400)
    }
  })

  test('requires authentication and redacts confidential fields for members', async () => {
    const member = createFixture()
    const unauthorized = await member.router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      body: JSON.stringify({}),
    })
    expect(unauthorized.status).toBe(401)

    const created = await member.router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workItemId: 'work-item-1',
        startAt: '2026-08-02T09:00:00.000Z',
        endAt: '2026-08-02T10:00:00.000Z',
        billable: true,
        currency: 'USD',
      }),
    })
    expect(created.status).toBe(201)
    const body = await created.json() as { entry: Record<string, unknown> }
    expect(body.entry.hourlyRateMinor).toBeUndefined()
    expect(body.entry.actualCostMinor).toBeUndefined()
  })

  test('records a categorized date-and-minutes entry and groups the summary by category', async () => {
    const { router } = createFixture()
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workItemId: 'work-item-1',
        date: '2026-08-03',
        minutes: 120,
        timeZone: 'Asia/Tokyo',
        category: 'meeting',
        billable: false,
      }),
    })
    expect(created.status).toBe(201)
    const { entry } = await created.json() as { entry: Record<string, unknown> }
    expect(entry).toMatchObject({ startAt: '2026-08-02T15:00:00.000Z', durationMinutes: 120, durationOnly: true, category: 'meeting' })

    const cleared = await router.request(`/api/teams/team-1/time-entries/${String(entry.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ expectedRevision: 1, category: null }),
    })
    expect(cleared.status).toBe(200)
    expect((await cleared.json() as { entry: Record<string, unknown> }).entry.category).toBeUndefined()

    const summary = await router.request(
      '/api/teams/team-1/time-tracking/summary?from=2026-08-03&to=2026-08-09&timeZone=Asia/Tokyo&groupBy=category',
      { headers },
    )
    expect(summary.status).toBe(200)
    expect(await summary.json()).toMatchObject({ groupBy: 'category', groups: [{ key: 'uncategorized', minutes: 120 }] })

    const invalid: unknown[] = [
      { workItemId: 'work-item-1', date: '2026-08-03', minutes: 60, category: 'lunch', billable: false },
      { workItemId: 'work-item-1', date: '2026-08-03', billable: false },
      { workItemId: 'work-item-1', date: '2026-08-03', minutes: 60, startAt: '2026-08-03T00:00:00.000Z', billable: false },
    ]
    for (const body of invalid) {
      const response = await router.request('/api/teams/team-1/time-entries', { method: 'POST', headers, body: JSON.stringify(body) })
      expect(response.status).toBe(400)
    }
  })

  test('allows managers to persist and read confidential rate data', async () => {
    const manager = createFixture(true)
    const created = await manager.router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workItemId: 'work-item-1',
        startAt: '2026-08-02T09:00:00.000Z',
        endAt: '2026-08-02T10:00:00.000Z',
        billable: true,
        currency: 'USD',
        hourlyRateMinor: 4_000,
      }),
    })
    expect(created.status).toBe(201)
    const body = await created.json() as { entry: { hourlyRateMinor: number; actualCostMinor: number } }
    expect(body.entry).toMatchObject({ hourlyRateMinor: 4_000, actualCostMinor: 4_000 })
  })

  test('rejects every mutation for a principal without business write access', async () => {
    const fixture = createProjectFixture()
    const created = await requestAs(fixture.router, 'bob', 'POST', '/api/teams/team-1/time-entries', draftBody('work-item-p1'))
    expect(created.status).toBe(201)
    const entry = readEntryRef(await created.json())

    const mutations: Array<[string, string, unknown]> = [
      ['POST', '/api/teams/team-1/time-entries', draftBody('work-item-p1')],
      ['PATCH', `/api/teams/team-1/time-entries/${entry.id}`, { expectedRevision: entry.revision, billable: false }],
      ['POST', `/api/teams/team-1/time-entries/${entry.id}/submit`, { expectedRevision: entry.revision }],
      ['POST', `/api/teams/team-1/time-entries/${entry.id}/approve`, { expectedRevision: entry.revision }],
      ['POST', '/api/teams/team-1/timesheet/approve', { from: '2026-08-01', to: '2026-08-03' }],
      ['POST', '/api/teams/team-1/timers', { workItemId: 'work-item-p1', billable: false }],
      ['POST', '/api/time-tracking/timers/timer-1/stop', {}],
      ['DELETE', '/api/time-tracking/timers/timer-1', undefined],
      ['DELETE', `/api/teams/team-1/time-entries/${entry.id}?expectedRevision=${entry.revision}`, undefined],
      ['PUT', '/api/teams/team-1/time-budget', { amountMinor: 1_000, expectedRevision: 0 }],
      ['PUT', '/api/teams/team-1/projects/project-1/time-budget', { amountMinor: 1_000, expectedRevision: 0 }],
    ]
    for (const [method, path, body] of mutations) {
      const response = await requestAs(fixture.router, 'guest', method, path, body)
      expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 })
      expect(await response.json()).toMatchObject({ code: 'WorkspaceRoleDenied' })
    }

    const listed = await requestAs(fixture.router, 'guest', 'GET', '/api/teams/team-1/time-entries')
    expect(listed.status).toBe(200)
  })

  test('lets a manager of one Project edit only entries of the Projects they manage', async () => {
    const fixture = createProjectFixture()
    const own = await createDraft(fixture.router, 'bob', 'work-item-p1')
    const other = await createDraft(fixture.router, 'bob', 'work-item-p2')

    const deniedOtherProject = await requestAs(fixture.router, 'alice', 'PATCH', `/api/teams/team-1/time-entries/${other.id}`, {
      expectedRevision: other.revision,
      billable: false,
    })
    expect(deniedOtherProject.status).toBe(403)
    expect(await deniedOtherProject.json()).toMatchObject({ code: 'TimeEntryAccessDenied' })

    const movedIntoOtherProject = await requestAs(fixture.router, 'alice', 'PATCH', `/api/teams/team-1/time-entries/${own.id}`, {
      expectedRevision: own.revision,
      workItemId: 'work-item-p2',
    })
    expect(movedIntoOtherProject.status).toBe(403)

    const allowed = await requestAs(fixture.router, 'alice', 'PATCH', `/api/teams/team-1/time-entries/${own.id}`, {
      expectedRevision: own.revision,
      billable: false,
    })
    expect(allowed.status).toBe(200)
  })

  test('decides who manages an entry from its stored Project, not its Work Item', async () => {
    const fixture = createProjectFixture()
    const entry = await createDraft(fixture.router, 'bob', 'work-item-p2')
    fixture.workItemProjects['work-item-p2'] = 'project-1'

    const response = await requestAs(fixture.router, 'alice', 'PATCH', `/api/teams/team-1/time-entries/${entry.id}`, {
      expectedRevision: entry.revision,
      billable: false,
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'TimeEntryAccessDenied' })
  })

  test('rejects an edit that targets a revision newer than the one authorized', async () => {
    const fixture = createProjectFixture()
    const entry = await createDraft(fixture.router, 'bob', 'work-item-p1')
    fixture.hooks.beforeVerifyWorkItem = async () => {
      await fixture.service.updateEntry({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        entryId: entry.id,
        actorUserId: 'bob',
        canManageRates: false,
        expectedRevision: entry.revision,
        workItemId: 'work-item-p2',
        projectId: 'project-2',
      })
    }

    const response = await requestAs(fixture.router, 'alice', 'PATCH', `/api/teams/team-1/time-entries/${entry.id}`, {
      expectedRevision: entry.revision + 1,
      billable: false,
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'TimeEntryRevisionConflict' })
    expect((await fixture.service.getEntry('workspace-1', 'team-1', entry.id)).billable).toBe(true)
  })

  test('lets a Team time manager list, approve, and read history of another member entry without a Project', async () => {
    const fixture = createProjectFixture()
    const entry = await createDraft(fixture.router, 'bob', 'work-item-none')
    const submitted = await requestAs(fixture.router, 'bob', 'POST', `/api/teams/team-1/time-entries/${entry.id}/submit`, {
      expectedRevision: entry.revision,
    })
    expect(submitted.status).toBe(200)
    const submittedEntry = readEntryRef(await submitted.json())

    const queue = await requestAs(fixture.router, 'alice', 'GET', '/api/teams/team-1/time-entries?status=submitted')
    expect(readEntryIds(await queue.json())).toEqual([entry.id])

    const approved = await requestAs(fixture.router, 'alice', 'POST', `/api/teams/team-1/time-entries/${entry.id}/approve`, {
      expectedRevision: submittedEntry.revision,
    })
    expect(approved.status).toBe(200)
    expect(await approved.json()).toMatchObject({ entry: { id: entry.id, status: 'approved' } })

    const history = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-entries/${entry.id}/history`)
    expect(history.status).toBe(200)
  })

  test('shows a member their own entries without a Project but not other members ones', async () => {
    const fixture = createProjectFixture()
    const own = await createDraft(fixture.router, 'bob', 'work-item-none')
    const other = await createDraft(fixture.router, 'alice', 'work-item-none')

    const listed = await requestAs(fixture.router, 'bob', 'GET', '/api/teams/team-1/time-entries')
    expect(readEntryIds(await listed.json())).toEqual([own.id])
    const otherUser = await requestAs(fixture.router, 'bob', 'GET', '/api/teams/team-1/time-entries?userId=alice')
    expect(readEntryIds(await otherUser.json())).toEqual([own.id])

    const deniedHistory = await requestAs(fixture.router, 'bob', 'GET', `/api/teams/team-1/time-entries/${other.id}/history`)
    expect(deniedHistory.status).toBe(403)

    const submitted = await requestAs(fixture.router, 'bob', 'POST', '/api/teams/team-1/timesheet/submit', {
      from: '2026-08-02T00:00:00.000Z',
      to: '2026-08-03T00:00:00.000Z',
    })
    expect(await submitted.json()).toMatchObject({ count: 1, entries: [{ id: own.id, status: 'submitted' }] })

    const approved = await requestAs(fixture.router, 'alice', 'POST', '/api/teams/team-1/timesheet/approve', {
      from: '2026-08-02T00:00:00.000Z',
      to: '2026-08-03T00:00:00.000Z',
    })
    expect(await approved.json()).toMatchObject({ count: 1, entries: [{ id: own.id, status: 'approved' }] })
  })

  test('submits the member own time of every Team at once and lists it per Team', async () => {
    const fixture = createProjectFixture()
    const own = await createDraft(fixture.router, 'bob', 'work-item-p1')
    await createDraft(fixture.router, 'alice', 'work-item-p1')
    const otherTeam = await requestAs(fixture.router, 'bob', 'POST', '/api/teams/team-2/time-entries', draftBody('work-item-p1'))
    expect(otherTeam.status).toBe(201)
    const ownInOtherTeam = readEntryRef(await otherTeam.json())
    const period = { from: '2026-08-02T00:00:00.000Z', to: '2026-08-03T00:00:00.000Z' }

    const listed = await requestAs(
      fixture.router,
      'bob',
      'GET',
      `/api/time-tracking/my-timesheet?from=${period.from}&to=${period.to}`,
    )
    expect(listed.status).toBe(200)
    const sheet = await listed.json()
    expect(sheet).toMatchObject({
      timeZone: 'UTC',
      teams: [
        {
          teamId: 'team-1',
          name: 'Team 1',
          canRecordTime: true,
          canManageTeam: false,
          timesheet: { canManageTeam: false },
          entries: [{ id: own.id, status: 'draft' }],
        },
        { teamId: 'team-2', name: 'Team 2', canRecordTime: true, canManageTeam: false, entries: [{ id: ownInOtherTeam.id, status: 'draft' }] },
      ],
    })
    expect(sheet.teams[0].entries).toHaveLength(1)

    // A manager is told so, while the totals stay their own; a guest only reads.
    const managerSheet = await requestAs(fixture.router, 'alice', 'GET', `/api/time-tracking/my-timesheet?from=${period.from}&to=${period.to}`)
    expect(await managerSheet.json()).toMatchObject({
      teams: [{ teamId: 'team-1', canRecordTime: true, canManageTeam: true, timesheet: { canManageTeam: false } }, { teamId: 'team-2' }],
    })
    const guestSheet = await requestAs(fixture.router, 'guest', 'GET', `/api/time-tracking/my-timesheet?from=${period.from}&to=${period.to}`)
    expect(await guestSheet.json()).toMatchObject({ teams: [{ teamId: 'team-1', canRecordTime: false }, { teamId: 'team-2', canRecordTime: false }] })

    const submitBody = {
      ...period,
      entries: sheet.teams.flatMap((team: { teamId: string; entries: Array<{ id: string; revision: number }> }) =>
        team.entries.map((entry) => ({ teamId: team.teamId, entryId: entry.id, expectedRevision: entry.revision }))),
    }
    const submitOnce = async () => await fixture.router.request('/api/time-tracking/my-timesheet/submit', {
      method: 'POST',
      headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json', 'Idempotency-Key': 'my-week-1' },
      body: JSON.stringify(submitBody),
    })
    const submitted = await submitOnce()
    expect(submitted.status).toBe(200)
    const expectedResult = {
      count: 2,
      failedEntryIds: [],
      partialFailure: false,
      teams: [
        { teamId: 'team-1', count: 1, failedEntryIds: [] },
        { teamId: 'team-2', count: 1, failedEntryIds: [] },
      ],
    }
    expect(await submitted.json()).toEqual(expectedResult)

    // A retry after a lost response replays each entry and leaves drafts created since alone.
    const later = await createDraft(fixture.router, 'bob', 'work-item-p1')
    const retried = await submitOnce()
    expect(await retried.json()).toEqual(expectedResult)
    const laterRead = await requestAs(fixture.router, 'bob', 'GET', '/api/teams/team-1/time-entries?userId=bob')
    expect((await laterRead.json()).entries).toContainEqual(expect.objectContaining({ id: later.id, status: 'draft' }))

    // Each Team's manager approves the submitted time in that Team's own flow.
    const approved = await requestAs(fixture.router, 'alice', 'POST', '/api/teams/team-2/timesheet/approve', period)
    expect(await approved.json()).toMatchObject({ count: 1, entries: [{ id: ownInOtherTeam.id, status: 'approved' }] })

    const guest = await requestAs(fixture.router, 'guest', 'POST', '/api/time-tracking/my-timesheet/submit', submitBody)
    expect(guest.status).toBe(403)
  })

  test('totals only the member own time in timesheets, summaries, and exports', async () => {
    const fixture = createProjectFixture()
    await createDraft(fixture.router, 'bob', 'work-item-none')
    await createDraft(fixture.router, 'alice', 'work-item-p1')
    await createDraft(fixture.router, 'alice', 'work-item-p2')
    const period = 'from=2026-08-02T00:00:00.000Z&to=2026-08-03T00:00:00.000Z'

    const timesheet = await requestAs(fixture.router, 'bob', 'GET', `/api/teams/team-1/timesheet?${period}`)
    expect(timesheet.status).toBe(200)
    const sheet = await timesheet.json()
    expect(sheet).toMatchObject({ canManageTeam: false, costsRedacted: true })
    expect(readTotalMinutes(sheet.days)).toBe(60)

    const summary = await requestAs(fixture.router, 'bob', 'GET', `/api/teams/team-1/time-tracking/summary?${period}&groupBy=user`)
    expect(await summary.json()).toMatchObject({
      canManageTeam: false,
      totalMinutes: 60,
      groups: [{ key: 'bob', minutes: 60 }],
    })

    const csv = await requestAs(fixture.router, 'bob', 'GET', `/api/teams/team-1/time-tracking/export?${period}&groupBy=user`)
    const rows = (await csv.text()).trim().split('\n')
    expect(rows).toHaveLength(2)
    expect(rows[1]).toStartWith('bob,60,')
  })

  test('narrows the entry list to one Work Item within the caller scope', async () => {
    const fixture = createProjectFixture()
    const bobOnNone = await createDraft(fixture.router, 'bob', 'work-item-none')
    const aliceOnNone = await createDraft(fixture.router, 'alice', 'work-item-none')
    await createDraft(fixture.router, 'alice', 'work-item-p2')

    const managerList = await requestAs(fixture.router, 'alice', 'GET', '/api/teams/team-1/time-entries?workItemId=work-item-none')
    expect(readEntryIds(await managerList.json()).toSorted()).toEqual([bobOnNone.id, aliceOnNone.id].toSorted())
    const memberList = await requestAs(fixture.router, 'bob', 'GET', '/api/teams/team-1/time-entries?workItemId=work-item-none')
    expect(readEntryIds(await memberList.json())).toEqual([bobOnNone.id])
  })

  test('totals every member time per Work Item for a member who can see the Work Items', async () => {
    const fixture = createProjectFixture()
    await createDraft(fixture.router, 'bob', 'work-item-p2')
    await createDraft(fixture.router, 'alice', 'work-item-p2')
    await createDraft(fixture.router, 'alice', 'work-item-none')
    const period = 'from=2026-08-02T00:00:00.000Z&to=2026-08-03T00:00:00.000Z'

    const summary = await requestAs(fixture.router, 'bob', 'GET', `/api/teams/team-1/time-tracking/summary?${period}&groupBy=work-item`)
    expect(await summary.json()).toMatchObject({
      canManageTeam: false,
      costsRedacted: true,
      totalMinutes: 180,
      groups: [{ key: 'work-item-none', minutes: 60 }, { key: 'work-item-p2', minutes: 120 }],
    })
  })

  test('totals other members time only from managed Projects and outside Projects for a Team time manager', async () => {
    const fixture = createProjectFixture()
    await createDraft(fixture.router, 'bob', 'work-item-p1')
    await createDraft(fixture.router, 'bob', 'work-item-p2')
    await createDraft(fixture.router, 'bob', 'work-item-none')
    await createDraft(fixture.router, 'alice', 'work-item-p2')
    const period = 'from=2026-08-02T00:00:00.000Z&to=2026-08-03T00:00:00.000Z'

    const timesheet = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/timesheet?${period}`)
    const sheet = await timesheet.json()
    expect(sheet).toMatchObject({ canManageTeam: true, costsRedacted: false })
    expect(readTotalMinutes(sheet.days)).toBe(180)

    const summary = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-tracking/summary?${period}&groupBy=user`)
    expect(await summary.json()).toMatchObject({
      canManageTeam: true,
      totalMinutes: 180,
      groups: [{ key: 'alice', minutes: 60 }, { key: 'bob', minutes: 120 }],
    })
  })

  test('lists other users entries and history only from the Projects the manager manages', async () => {
    const fixture = createProjectFixture()
    const managed = await createDraft(fixture.router, 'bob', 'work-item-p1')
    const unmanaged = await createDraft(fixture.router, 'bob', 'work-item-p2')
    const aliceOwn = await createDraft(fixture.router, 'alice', 'work-item-p2')

    const everyone = await requestAs(fixture.router, 'alice', 'GET', '/api/teams/team-1/time-entries')
    expect(everyone.status).toBe(200)
    expect(readEntryIds(await everyone.json())).toEqual([managed.id])

    const bob = await requestAs(fixture.router, 'alice', 'GET', '/api/teams/team-1/time-entries?userId=bob')
    expect(readEntryIds(await bob.json())).toEqual([managed.id])

    const self = await requestAs(fixture.router, 'alice', 'GET', '/api/teams/team-1/time-entries?userId=alice')
    expect(readEntryIds(await self.json())).toEqual([aliceOwn.id])

    const deniedHistory = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-entries/${unmanaged.id}/history`)
    expect(deniedHistory.status).toBe(403)
    const allowedHistory = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-entries/${managed.id}/history`)
    expect(allowedHistory.status).toBe(200)
    const ownHistory = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-entries/${aliceOwn.id}/history`)
    expect(ownHistory.status).toBe(200)
  })

  test('returns a Project budget only to a manager of that Project', async () => {
    const fixture = createProjectFixture()
    for (const projectId of ['project-1', 'project-2']) {
      await fixture.service.saveBudget({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        scopeType: 'project',
        scopeId: projectId,
        amountMinor: 50_000,
        currency: 'USD',
        expectedRevision: 0,
        updatedBy: 'admin',
      })
    }
    const summaryPath = (projectId: string) =>
      `/api/teams/team-1/time-tracking/summary?from=2026-08-01&to=2026-08-03&budgetScope=project&projectId=${projectId}`

    const unmanaged = await requestAs(fixture.router, 'alice', 'GET', summaryPath('project-2'))
    expect(unmanaged.status).toBe(200)
    expect(await unmanaged.json()).not.toHaveProperty('budget')

    const managed = await requestAs(fixture.router, 'alice', 'GET', summaryPath('project-1'))
    expect(managed.status).toBe(200)
    expect(await managed.json()).toMatchObject({ budget: { scopeId: 'project-1', amountMinor: 50_000 } })
  })

  test('records a meeting without a Work Item and carries it through submit, approval, and reports', async () => {
    const fixture = createProjectFixture()
    const meetingBody = { category: 'meeting', projectId: 'project-1', date: '2026-08-03', minutes: 120, timeZone: 'Asia/Tokyo', billable: false }
    const created = await requestAs(fixture.router, 'bob', 'POST', '/api/teams/team-1/time-entries', meetingBody)
    expect(created.status).toBe(201)
    const { entry } = await created.json() as { entry: Record<string, unknown> }
    expect(entry).toMatchObject({ projectId: 'project-1', category: 'meeting', durationMinutes: 120, durationOnly: true, status: 'draft' })
    expect(entry.workItemId).toBeUndefined()

    const withoutCategory = await requestAs(fixture.router, 'bob', 'POST', '/api/teams/team-1/time-entries', { ...meetingBody, category: undefined })
    expect(withoutCategory.status).toBe(400)
    expect(await withoutCategory.json()).toMatchObject({ code: 'TimeEntryCategoryRequired' })
    const otherProject = await requestAs(fixture.router, 'bob', 'POST', '/api/teams/team-1/time-entries', { ...meetingBody, projectId: 'project-3' })
    expect(otherProject.status).toBe(403)

    const submitted = await requestAs(fixture.router, 'bob', 'POST', `/api/teams/team-1/time-entries/${String(entry.id)}/submit`, { expectedRevision: 1 })
    expect(submitted.status).toBe(200)
    const approved = await requestAs(fixture.router, 'alice', 'POST', `/api/teams/team-1/time-entries/${String(entry.id)}/approve`, { expectedRevision: 2 })
    expect(approved.status).toBe(200)
    const history = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-entries/${String(entry.id)}/history`)
    expect(history.status).toBe(200)

    const period = 'from=2026-08-03&to=2026-08-09&timeZone=Asia/Tokyo'
    const byWorkItem = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-tracking/summary?${period}&groupBy=work-item`)
    expect(await byWorkItem.json()).toMatchObject({ totalMinutes: 120, groups: [{ key: 'no-work-item', label: 'No Work Item', minutes: 120 }] })
    const csv = await requestAs(fixture.router, 'alice', 'GET', `/api/teams/team-1/time-tracking/export?${period}&groupBy=category`)
    expect(await csv.text()).toContain('meeting,120,0,1')
  })

  test('turns a Work Item entry into indirect work only when it keeps a category', async () => {
    const fixture = createProjectFixture()
    const draft = await createDraft(fixture.router, 'bob', 'work-item-p1')
    const path = `/api/teams/team-1/time-entries/${draft.id}`
    const uncategorized = await requestAs(fixture.router, 'bob', 'PATCH', path, { expectedRevision: draft.revision, workItemId: null })
    expect(uncategorized.status).toBe(400)
    expect(await uncategorized.json()).toMatchObject({ code: 'TimeEntryCategoryRequired' })

    const indirect = await requestAs(fixture.router, 'bob', 'PATCH', path, { expectedRevision: draft.revision, workItemId: null, category: 'management' })
    expect(indirect.status).toBe(200)
    const { entry } = await indirect.json() as { entry: Record<string, unknown> }
    expect(entry).toMatchObject({ projectId: 'project-1', category: 'management' })
    expect(entry.workItemId).toBeUndefined()

    const deniedProject = await requestAs(fixture.router, 'bob', 'PATCH', path, { expectedRevision: entry.revision, projectId: 'project-3' })
    expect(deniedProject.status).toBe(403)
    const moved = await requestAs(fixture.router, 'bob', 'PATCH', path, { expectedRevision: entry.revision, projectId: 'project-2' })
    expect(moved.status).toBe(200)
    expect((await moved.json() as { entry: Record<string, unknown> }).entry.projectId).toBe('project-2')
  })

  test('keeps a date-and-minutes entry when an edit repeats its times or sends new minutes', async () => {
    const { router } = createFixture()
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'meeting', date: '2026-08-03', minutes: 60, timeZone: 'Asia/Tokyo', billable: false }),
    })
    const { entry } = await created.json() as { entry: { id: string; startAt: string; endAt: string } }
    /** Patches the entry and returns the updated entry. */
    const patch = async (body: Record<string, unknown>) => {
      const response = await router.request(`/api/teams/team-1/time-entries/${entry.id}`, { method: 'PATCH', headers, body: JSON.stringify(body) })
      expect(response.status).toBe(200)
      return (await response.json() as { entry: Record<string, unknown> }).entry
    }

    expect(await patch({ expectedRevision: 1, startAt: entry.startAt, endAt: entry.endAt, description: 'Weekly sync' }))
      .toMatchObject({ durationOnly: true, durationMinutes: 60, description: 'Weekly sync' })
    expect(await patch({ expectedRevision: 2, date: '2026-08-04', minutes: 90, timeZone: 'Asia/Tokyo' }))
      .toMatchObject({ durationOnly: true, durationMinutes: 90, startAt: '2026-08-03T15:00:00.000Z' })
    const timed = await patch({ expectedRevision: 3, startAt: '2026-08-04T01:00:00.000Z', endAt: '2026-08-04T02:00:00.000Z' })
    expect(timed.durationOnly).toBeUndefined()
  })

  test('replays a retried delete with the same key instead of reporting the entry missing', async () => {
    const { router } = createFixture(false, createIdempotencyStore())
    const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' }
    const created = await router.request('/api/teams/team-1/time-entries', {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'meeting', date: '2026-08-03', minutes: 60, billable: false }),
    })
    const { entry } = await created.json() as { entry: { id: string } }
    /** Deletes the entry with an idempotency key. */
    const remove = (key: string, entryId = entry.id) => router.request(`/api/teams/team-1/time-entries/${entryId}?expectedRevision=1`, {
      method: 'DELETE',
      headers: { ...headers, 'Idempotency-Key': key },
    })
    expect((await remove('delete-1')).status).toBe(204)
    expect((await remove('delete-1')).status).toBe(204)
    expect((await remove('delete-2')).status).toBe(404)
    expect((await remove('delete-3', 'missing-entry')).status).toBe(404)
  })

  test('lets only the owner delete a draft or rejected entry', async () => {
    const fixture = createProjectFixture()
    /** Deletes an entry as one fixture user at a revision. */
    const remove = (userKey: string, entryId: string, revision?: number) => requestAs(
      fixture.router,
      userKey,
      'DELETE',
      `/api/teams/team-1/time-entries/${entryId}${revision === undefined ? '' : `?expectedRevision=${revision}`}`,
    )

    const draft = await createDraft(fixture.router, 'bob', 'work-item-p1')
    expect((await remove('alice', draft.id, draft.revision)).status).toBe(403)
    expect((await remove('guest', draft.id, draft.revision)).status).toBe(403)
    expect((await remove('bob', draft.id)).status).toBe(400)
    expect((await remove('bob', draft.id, draft.revision + 1)).status).toBe(409)
    expect((await remove('bob', draft.id, draft.revision)).status).toBe(204)
    expect((await remove('bob', draft.id, draft.revision)).status).toBe(404)
    const listed = await requestAs(fixture.router, 'bob', 'GET', '/api/teams/team-1/time-entries')
    expect(readEntryIds(await listed.json())).not.toContain(draft.id)

    const submitted = await createDraft(fixture.router, 'bob', 'work-item-p1')
    await requestAs(fixture.router, 'bob', 'POST', `/api/teams/team-1/time-entries/${submitted.id}/submit`, { expectedRevision: 1 })
    const notDeletable = await remove('bob', submitted.id, 2)
    expect(notDeletable.status).toBe(409)
    expect(await notDeletable.json()).toMatchObject({ code: 'TimeEntryNotDeletable' })
    await requestAs(fixture.router, 'alice', 'POST', `/api/teams/team-1/time-entries/${submitted.id}/approve`, { expectedRevision: 2 })
    expect((await remove('bob', submitted.id, 3)).status).toBe(409)

    const rejected = await createDraft(fixture.router, 'bob', 'work-item-p1')
    await requestAs(fixture.router, 'bob', 'POST', `/api/teams/team-1/time-entries/${rejected.id}/submit`, { expectedRevision: 1 })
    await requestAs(fixture.router, 'alice', 'POST', `/api/teams/team-1/time-entries/${rejected.id}/reject`, { expectedRevision: 2, reason: 'Duplicate' })
    expect((await remove('bob', rejected.id, 3)).status).toBe(204)
  })

  test('commits the owner authorization checks with the delete', async () => {
    const fixture = createProjectFixture()
    const draft = await createDraft(fixture.router, 'bob', 'work-item-p1')
    const deleteEntry = spyOn(fixture.service, 'deleteEntry')

    const response = await requestAs(
      fixture.router,
      'bob',
      'DELETE',
      `/api/teams/team-1/time-entries/${draft.id}?expectedRevision=${draft.revision}`,
    )

    expect(response.status).toBe(204)
    expect(deleteEntry).toHaveBeenCalledWith(expect.objectContaining({
      authorizationConditionChecks: [authorizationCheckFor('bob')],
    }))
  })
})

/**
 * Builds a stand-in authorization check that names the member it fences.
 *
 * @param userKey - Fixture user the check belongs to.
 * @returns A transaction condition check item.
 */
function authorizationCheckFor(userKey: string) {
  return {
    ConditionCheck: {
      TableName: 'workspace-access-table',
      Key: { workspaceId: 'workspace-1', recordKey: `MEMBER#${userKey}` },
      ConditionExpression: 'attribute_exists(recordKey)',
    },
  }
}

/** Project role held by a fixture user, keyed by Project ID. */
type FixtureProjectRoles = Record<string, 'viewer' | 'member' | 'manager'>

/**
 * Creates a router fixture with two Projects in one Team and per-user Project roles.
 *
 * `alice` manages project-1 and is a member of project-2, `bob` is a member of both,
 * and `guest` is a Workspace guest with the manager role on project-1.
 */
function createProjectFixture() {
  const service = new TimeTrackingService(new InMemoryTimeTrackingRepository(), {
    idempotency: createIdempotencyStore(),
    now: () => new Date('2026-08-02T12:00:00.000Z'),
    createId: (() => {
      let id = 0
      return () => `id-${++id}`
    })(),
  })
  const roles: Record<string, FixtureProjectRoles> = {
    alice: { 'project-1': 'manager', 'project-2': 'member' },
    bob: { 'project-1': 'member', 'project-2': 'member' },
    guest: { 'project-1': 'manager' },
  }
  const workItemProjects: Record<string, string | null> = {
    'work-item-p1': 'project-1',
    'work-item-p2': 'project-2',
    'work-item-none': null,
  }
  const hooks: { beforeVerifyWorkItem?: () => Promise<void> } = {}
  const rank = { viewer: 0, member: 1, manager: 2 } as const
  const projectsWith = (userKey: string, minimum: keyof typeof rank) =>
    new Set(Object.entries(roles[userKey] ?? {}).filter(([, role]) => rank[role] >= rank[minimum]).map(([projectId]) => projectId))
  const deny = () => new TimeTrackingError(403, 'ProjectAccessDenied', 'Access denied.')
  const router = createTimeTrackingRouter({
    readBearerAccessToken: (context) => context.req.header('Authorization')?.replace(/^Bearer\s+/u, ''),
    authenticate: async (accessToken) => ({ directoryId: 'workspace-1', userKey: accessToken }),
    requireWrite: (principal) => {
      if (principal.userKey === 'guest') {
        throw new TimeTrackingError(403, 'WorkspaceRoleDenied', 'Guest members have read-only Workspace access.')
      }
    },
    requireTeamPermission: async (principal, _teamId, minimum) => {
      if (projectsWith(principal.userKey, minimum).size === 0) throw deny()
    },
    listTimeTrackingTeams: async (principal, minimum) =>
      projectsWith(principal.userKey, minimum).size === 0
        ? []
        : [{ teamId: 'team-1', name: 'Team 1' }, { teamId: 'team-2', name: 'Team 2' }],
    canManageRates: async (principal) => projectsWith(principal.userKey, 'manager').size > 0,
    canManageWholeTeam: async () => false,
    canManageWorkspacePeriods: async () => false,
    listWorkspaceTeams: async () => [],
    getAccessibleProjectIds: async (principal) => projectsWith(principal.userKey, 'viewer'),
    getManagedProjectIds: async (principal) => projectsWith(principal.userKey, 'manager'),
    verifyProject: async (principal, _teamId, projectId, minimum) => {
      if (!projectsWith(principal.userKey, minimum).has(projectId)) throw deny()
    },
    verifyWorkItem: async (principal, _teamId, workItemId, minimum = 'member') => {
      const hook = hooks.beforeVerifyWorkItem
      hooks.beforeVerifyWorkItem = undefined
      await hook?.()
      const projectId = workItemProjects[workItemId]
      if (projectId === undefined) throw deny()
      if (projectId === null) {
        if (projectsWith(principal.userKey, minimum).size === 0) throw deny()
        return undefined
      }
      if (!projectsWith(principal.userKey, minimum).has(projectId)) throw deny()
      return projectId
    },
    createAuthorizationConditionChecks: (principal) => [authorizationCheckFor(principal.userKey)],
    isWorkItemUnavailable: () => false,
    listOwnWorkItemActions: async () => ({ actions: [], complete: true }),
    getTimeTracking: () => service,
    readJson: async (request) => await request.json(),
    mapError: (context, error) => {
      if (error instanceof TimeTrackingError) {
        return context.json({ code: error.code, message: error.message }, toTimeTrackingHttpStatus(error.status))
      }
      throw error
    },
  })
  return { router, service, workItemProjects, hooks }
}

/**
 * Sends a request as one fixture user.
 *
 * @param router - Router under test.
 * @param userKey - Fixture user, also used as the bearer token.
 * @param method - HTTP method.
 * @param path - Request path.
 * @param body - Optional JSON body.
 * @returns The router response.
 */
async function requestAs(
  router: ReturnType<typeof createTimeTrackingRouter>,
  userKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return await router.request(path, {
    method,
    headers: { Authorization: `Bearer ${userKey}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/**
 * Builds a valid manual entry body for a Work Item.
 *
 * @param workItemId - Work Item that receives the time.
 * @returns The JSON request body.
 */
function draftBody(workItemId: string) {
  return {
    workItemId,
    startAt: '2026-08-02T09:00:00.000Z',
    endAt: '2026-08-02T10:00:00.000Z',
    billable: true,
    currency: 'USD',
  }
}

/**
 * Creates a draft entry as one fixture user.
 *
 * @param router - Router under test.
 * @param userKey - Entry owner.
 * @param workItemId - Work Item that receives the time.
 * @returns The created entry ID and revision.
 */
async function createDraft(
  router: ReturnType<typeof createTimeTrackingRouter>,
  userKey: string,
  workItemId: string,
): Promise<{ id: string; revision: number }> {
  const response = await requestAs(router, userKey, 'POST', '/api/teams/team-1/time-entries', draftBody(workItemId))
  expect(response.status).toBe(201)
  return readEntryRef(await response.json())
}

/**
 * Reads the ID and revision of the entry in a single-entry response.
 *
 * @param body - Parsed JSON response body.
 * @returns The entry ID and revision.
 */
function readEntryRef(body: unknown): { id: string; revision: number } {
  const entry = isFixtureRecord(body) ? body.entry : undefined
  if (!isFixtureRecord(entry) || typeof entry.id !== 'string' || typeof entry.revision !== 'number') {
    throw new Error('The response does not contain a time entry.')
  }
  return { id: entry.id, revision: entry.revision }
}

/**
 * Reads the entry IDs of a list response.
 *
 * @param body - Parsed JSON response body.
 * @returns Entry IDs in response order.
 */
function readEntryIds(body: unknown): string[] {
  const entries = isFixtureRecord(body) ? body.entries : undefined
  if (!Array.isArray(entries)) throw new Error('The response does not contain an entry list.')
  return entries.map((entry: unknown) => {
    if (!isFixtureRecord(entry) || typeof entry.id !== 'string') throw new Error('The entry list contains an invalid entry.')
    return entry.id
  })
}

/**
 * Checks whether a parsed JSON value is an object record.
 *
 * @param value - Value to check.
 * @returns `true` for a non-array object.
 */
function isFixtureRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Sums the minutes of timesheet rows.
 *
 * @param rows - Parsed `days` or `weeks` rows of a timesheet response.
 * @returns Total minutes.
 */
function readTotalMinutes(rows: unknown): number {
  if (!Array.isArray(rows)) throw new Error('The timesheet does not contain rows.')
  return rows.reduce((sum: number, row: unknown) => {
    if (!isFixtureRecord(row) || typeof row.minutes !== 'number') throw new Error('The timesheet contains an invalid row.')
    return sum + row.minutes
  }, 0)
}
