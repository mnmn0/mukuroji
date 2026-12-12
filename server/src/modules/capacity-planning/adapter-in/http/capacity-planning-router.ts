import { Hono, type Context } from 'hono'
import type {
  CapacityPlanningGranularity,
  MyCalendarTimeOff,
  WorkItemScheduleCalendarPolicy,
  WorkspaceWeekStartDay,
  WorkloadCalendarSource,
  ResourceAssignmentStatus,
  WorkingSchedule,
  WorkingScheduleDay,
} from '@mukuroji/contracts'
import type { MutationAuditContext } from '../../../audit'
import { GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH, isWorkloadCalendarSource, workspaceWeekContaining } from '@mukuroji/contracts'
import {
  CapacityPlanningError,
  type CapacityPlanningService,
} from '../../capacity-planning'
import type { MemberTimeOffService } from '../../member-time-off'
import type { CalendarTimeOffRefresher } from '../../calendar-time-off-reading'
import { GOOGLE_CALENDAR_CALLBACK_PATH, type GoogleCalendarConnectionService, type GoogleCalendarMemberCondition } from '../../google-calendar-connection'

/** Milliseconds after a successful read during which a member cannot read again. */
const CALENDAR_REFRESH_INTERVAL_MS = 60_000
/** Milliseconds the provider calls of an on-demand read may take, within the API's 20-second limit. */
const CALENDAR_REFRESH_BUDGET_MS = 12_000
/**
 * Milliseconds Google may take to exchange a code and name the account, and then again to read the
 * new calendar, so a connection stays within the API's 20-second limit.
 */
const GOOGLE_CONNECT_BUDGET_MS = 7_000
/** How long a member's access must last after it is checked for the account write to rely on it. */
const ACTIVE_MEMBER_WRITE_MARGIN_MS = 60_000
/**
 * Milliseconds a disconnect may take, its save and the revocation at Google included, so it and its
 * answer stay within the API's 20-second limit; the revocation gets a short time of its own within it.
 */
const GOOGLE_DISCONNECT_BUDGET_MS = 15_000
/** Longest state or code accepted from Google's callback. */
const GOOGLE_CALLBACK_VALUE_MAX_LENGTH = 4_096

/** Minimum authenticated identity used by the capacity planning adapter. */
export type CapacityPlanningPrincipal = {
  /** Canonical Workspace identifier. */
  directoryId: string
  /** Canonical Workspace member key. */
  userKey: string
}

/** Team authorization context reused by all workload operations in one request. */
export type CapacityPlanningTeamPermission = {
  /** Project IDs visible to the principal, or undefined for the whole Team. */
  visibleProjectIds?: ReadonlySet<string>
  /** All Project IDs belonging to the Team. */
  teamProjectIds?: readonly string[]
  /** Whether confidential workload records may be returned. */
  canViewConfidential?: boolean
}

/** Visibility derived from one request-scoped Team authorization context. */
export type CapacityPlanningVisibility = {
  /** Member IDs visible to the principal, or undefined for the whole Team. */
  visibleMemberIds?: ReadonlySet<string>
  /** Project IDs visible to the principal, or undefined for the whole Team. */
  visibleProjectIds?: ReadonlySet<string>
  /** Whether confidential workload records may be returned. */
  canViewConfidential: boolean
}

/** A Team the principal may view, with the permission checked for it. */
export type CapacityPlanningViewableTeam = {
  /** Team identifier. */
  teamId: string
  /** Team display name. */
  name: string
  /** Viewer permission already checked for the Team. */
  permission: CapacityPlanningTeamPermission
}

/** Dependencies injected into the capacity planning HTTP adapter. */
export type CapacityPlanningRouterDependencies<Principal extends CapacityPlanningPrincipal> = {
  /** Reads the bearer token from a request. */
  readBearerAccessToken(context: Context): string | undefined
  /** Resolves a bearer token to an authenticated Workspace principal. */
  authenticate(accessToken: string, context: Context): Promise<Principal>
  /** Verifies Team access for the requested operation. */
  requireTeamPermission(principal: Principal, teamId: string, minimum: 'viewer' | 'member' | 'manager'): Promise<CapacityPlanningTeamPermission>
  /**
   * Lists the Teams whose workload the principal may view, with each Team's checked permission,
   * for the Workspace-wide workload read. Teams the principal cannot view are left out.
   */
  listWorkloadTeams(principal: Principal): Promise<CapacityPlanningViewableTeam[]>
  /** Resolves all workload visibility from the permission already checked by `withTeam`. */
  getWorkloadVisibility(principal: Principal, teamId: string, permission: CapacityPlanningTeamPermission): Promise<CapacityPlanningVisibility>
  /** Verifies that a member belongs to the authorized Team scope. */
  verifyMember(principal: Principal, teamId: string, memberId: string, permission: CapacityPlanningTeamPermission): Promise<void>
  /** Returns whether the principal may mutate another member's profile. */
  canManageMember(principal: Principal, teamId: string, memberId: string): Promise<boolean>
  /** Returns whether the principal is a Team manager who may confirm assignments. */
  canManageTeam(principal: Principal, teamId: string): Promise<boolean>
  /** Creates the request audit context for a mutation, or undefined when audit is not recorded. */
  createAuditContext?(context: Context, principal: Principal, body: unknown): MutationAuditContext | undefined
  /** Verifies Project access for a mutation. */
  verifyProject(principal: Principal, teamId: string, projectId: string, minimum: 'viewer' | 'member' | 'manager'): Promise<void>
  /** Verifies Work Item access and returns its owning Project when available. */
  verifyWorkItem(principal: Principal, teamId: string, workItemId: string, minimum: 'viewer' | 'member' | 'manager'): Promise<string | undefined>
  /** Returns the service bound to the current app. */
  getCapacityPlanning(): CapacityPlanningService
  /** Returns the calendar time-off service bound to the current app. */
  getMemberTimeOff(): MemberTimeOffService
  /** Returns the reader of members' calendars. */
  getCalendarTimeOffRefresher(): CalendarTimeOffRefresher
  /** Returns the members' Google Calendar connections. */
  getGoogleCalendarConnection(): GoogleCalendarConnectionService
  /**
   * Reads the Web app origin that Google's callback hands off to, when the registered redirect
   * URI points at an API host other than the Web app. The handoff stays a relative URL when it
   * returns `undefined` or is omitted.
   */
  readGoogleCalendarCallbackWebOrigin?(): string | undefined
  /**
   * Reads the mail address of the principal's membership, or `undefined` when there is none or it
   * is not active now. Read again before each calendar read and before its result is stored.
   */
  readMemberEmail(principal: Principal): Promise<string | undefined>
  /**
   * Reads whether the principal's membership is active and stays so until `until`, with the
   * transaction condition that keeps it unchanged until a write commits: `undefined` when it is not
   * active or its access expires by then, and no condition where the member store cannot check one.
   * The condition pins the member's version, and with it the expiry checked here.
   */
  readActiveMemberCondition(principal: Principal, until: number): Promise<{ condition?: GoogleCalendarMemberCondition } | undefined>
  /**
   * Reads the Workspace calendar that inheriting profiles follow; the default Workspace calendar
   * is used when omitted.
   */
  readWorkspaceCalendar?(principal: Principal): Promise<WorkItemScheduleCalendarPolicy>
  /**
   * Lists the Workspace Teams that are not archived, whatever the caller may view, so archived
   * Teams' records stay out of Workspace-wide totals; every stored Team counts when omitted.
   */
  listActiveTeamIds?(principal: Principal): Promise<ReadonlySet<string>>
  /** Reads the day the Workspace week starts on; weekly buckets start on Monday when omitted. */
  readWeekStartDay?(principal: Principal): Promise<WorkspaceWeekStartDay>
  /** Safely parses a JSON request body. */
  readJson(request: { json: () => Promise<unknown> }): Promise<unknown>
  /** Maps authentication, authorization, validation, and persistence failures to HTTP. */
  mapError(context: Context, error: unknown): Response
}

/** Creates authenticated workload, availability, resource request, and assignment routes. */
export function createCapacityPlanningRouter<Principal extends CapacityPlanningPrincipal>(
  dependencies: CapacityPlanningRouterDependencies<Principal>,
): Hono {
  const router = new Hono()

  router.get('/api/teams/:teamId/workload', async (context) => {
    return await withTeam(context, dependencies, 'viewer', async (principal, teamId, permission) => {
      const fromDate = readRequiredQuery(context, 'from')
      const toDate = readRequiredQuery(context, 'to')
      const granularity = readGranularity(context.req.query('granularity'))
      const visibility = await dependencies.getWorkloadVisibility(principal, teamId, permission)
      const canManage = await dependencies.canManageTeam(principal, teamId)
      const snapshot = await dependencies.getCapacityPlanning().getSnapshot({
        workspaceId: principal.directoryId,
        teamId,
        fromDate,
        toDate,
        granularity,
        viewerMemberId: principal.userKey,
        viewer: { memberId: principal.userKey, canManage },
        ...(visibility.visibleMemberIds ? { visibleMemberIds: visibility.visibleMemberIds } : {}),
        ...(visibility.visibleProjectIds ? { visibleProjectIds: visibility.visibleProjectIds } : {}),
        canViewConfidential: visibility.canViewConfidential,
        ...await readWorkspaceCalendarInput(principal, dependencies),
        ...await readActiveTeamIdsInput(principal, dependencies),
        ...await readWeekStartDayInput(principal, dependencies),
      })
      return context.json(snapshot)
    })
  })

  router.get('/api/workload', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      const fromDate = readRequiredQuery(context, 'from')
      const toDate = readRequiredQuery(context, 'to')
      const granularity = readGranularity(context.req.query('granularity'))
      const teams = await dependencies.listWorkloadTeams(principal)
      const visibilities = await Promise.all(teams.map(async (team) => {
        const visibility = await dependencies.getWorkloadVisibility(principal, team.teamId, team.permission)
        return {
          teamId: team.teamId,
          name: team.name,
          ...(visibility.visibleMemberIds ? { visibleMemberIds: visibility.visibleMemberIds } : {}),
          ...(visibility.visibleProjectIds ? { visibleProjectIds: visibility.visibleProjectIds } : {}),
          canViewConfidential: visibility.canViewConfidential,
        }
      }))
      const snapshot = await dependencies.getCapacityPlanning().getWorkspaceSnapshot({
        workspaceId: principal.directoryId,
        fromDate,
        toDate,
        granularity,
        viewerMemberId: principal.userKey,
        teams: visibilities,
        ...await readWorkspaceCalendarInput(principal, dependencies),
        ...await readActiveTeamIdsInput(principal, dependencies),
        ...await readWeekStartDayInput(principal, dependencies),
      })
      return context.json(snapshot)
    })
  })

  router.put('/api/teams/:teamId/workload/profiles/:memberId', async (context) => {
    return await withTeam(context, dependencies, 'member', async (principal, teamId, permission) => {
      const memberId = readRequiredString(context.req.param('memberId'), 'Member ID')
      await dependencies.verifyMember(principal, teamId, memberId, permission)
      const canManage = await dependencies.canManageMember(principal, teamId, memberId)
      if (!canManage && memberId !== principal.userKey) {
        throw new CapacityPlanningError(403, 'WorkloadProfileDenied', 'Only the member or a Team manager may change this profile.')
      }
      const body = asRecord(await dependencies.readJson(context.req))
      const calendarSource = readCalendarSource(body.calendarSource)
      const result = await dependencies.getCapacityPlanning().saveMemberProfile({
        workspaceId: principal.directoryId,
        teamId,
        memberId,
        ...(readOptionalString(body.displayName) ? { displayName: readOptionalString(body.displayName) } : {}),
        ...(readOptionalString(body.role) ? { role: readOptionalString(body.role) } : {}),
        skills: readStringArray(body.skills, 'Skills'),
        ...(calendarSource === undefined ? {} : { calendarSource }),
        timeZone: readRequiredString(body.timeZone, 'Timezone'),
        schedule: readWorkingSchedule(body.schedule),
        holidays: readHolidays(body.holidays),
        expectedRevision: readRequiredInteger(body.expectedRevision, 'Expected profile revision'),
        expectedTeamRevision: readRequiredInteger(body.expectedTeamRevision, 'Expected Team revision'),
        actorMemberId: principal.userKey,
      }, auditOptions(context, dependencies, principal, body))
      return context.json({ profile: result })
    })
  })

  router.get('/api/me/calendar-time-off', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      return context.json(await readMyCalendarTimeOff(principal, dependencies, googleAccountAnswer(context)))
    })
  })

  router.post('/api/me/calendar-time-off/refresh', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      const timeOff = dependencies.getMemberTimeOff()
      const before = await timeOff.getMine(principal.directoryId, principal.userKey)
      const now = Date.now()
      if (before.connections.some((connection) => connection.readAt && now - Date.parse(connection.readAt) < CALENDAR_REFRESH_INTERVAL_MS)) {
        throw new CapacityPlanningError(429, 'CalendarTimeOffRefreshTooSoon', 'Calendars were read less than a minute ago.')
      }
      const email = await requireMemberEmail(principal, dependencies)
      await dependencies.getCalendarTimeOffRefresher().refreshMember(
        principal.directoryId,
        { memberId: principal.userKey, email },
        {
          budgetMs: CALENDAR_REFRESH_BUDGET_MS,
          ...readCorrelationId(context.req.header('X-Correlation-Id')),
          // Access can end while Microsoft answers; the read is then neither continued nor stored.
          mayRead: async () => await dependencies.readMemberEmail(principal) !== undefined,
        },
      )
      return context.json(await readMyCalendarTimeOff(principal, dependencies, googleAccountAnswer(context)))
    })
  })

  router.post('/api/me/calendar-time-off/google/authorization', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      context.header('Cache-Control', 'no-store')
      await requireMemberEmail(principal, dependencies)
      return context.json(await dependencies.getGoogleCalendarConnection().begin(principal.directoryId, principal.userKey))
    })
  })

  // Google returns here without a Mukuroji sign-in, so completing here would let anyone holding the
  // consent URL connect their account to the member. The values go to the Web app in the fragment,
  // which is not sent to servers or in Referer, and the signed-in member completes the connection.
  router.get(GOOGLE_CALENDAR_CALLBACK_PATH, (context) => {
    context.header('Cache-Control', 'no-store')
    context.header('Referrer-Policy', 'no-referrer')
    const state = readCallbackValue(context.req.query('state'))
    const code = readCallbackValue(context.req.query('code'))
    const fragment = new URLSearchParams()
    if (state === undefined || (code === undefined && context.req.query('error') === undefined)) {
      fragment.set('error', 'invalid-callback')
    } else {
      fragment.set('state', state)
      if (context.req.query('error') !== undefined || code === undefined) fragment.set('cancelled', 'true')
      else fragment.set('code', code)
    }
    return context.redirect(`${dependencies.readGoogleCalendarCallbackWebOrigin?.() ?? ''}${GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH}#${fragment.toString()}`, 303)
  })

  router.post('/api/me/calendar-time-off/google/connection', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      context.header('Cache-Control', 'no-store')
      const body = asRecord(await dependencies.readJson(context.req))
      const state = readCallbackValue(body.state)
      if (state === undefined) throw new CapacityPlanningError(400, 'InvalidRequest', 'state is required.')
      if (body.code !== undefined && readCallbackValue(body.code) === undefined) {
        throw new CapacityPlanningError(400, 'InvalidRequest', 'code must be a non-empty string.')
      }
      const code = readCallbackValue(body.code)
      const email = await requireMemberEmail(principal, dependencies)
      const { connected, accountName, generation } = await dependencies.getGoogleCalendarConnection().complete(
        principal.directoryId,
        principal.userKey,
        { state, ...(code === undefined ? {} : { code }) },
        Date.now() + GOOGLE_CONNECT_BUDGET_MS,
        // Access can end while Google answers or while the account is written; it is then not kept.
        // An expiry is not a write the condition sees, so access must outlast the write by a margin.
        {
          activeMember: async () => await dependencies.readActiveMemberCondition(principal, Date.now() + ACTIVE_MEMBER_WRITE_MARGIN_MS),
          ...readCorrelationId(context.req.header('X-Correlation-Id')),
        },
      )
      if (!connected) return context.json(await readMyCalendarTimeOff(principal, dependencies, googleAccountAnswer(context)))
      // The account is connected from here on, whether or not its first read is stored; a first
      // read that stored nothing shows as a failed read of the connected account, here and in every
      // later read of the member's calendars, until a read is stored.
      try {
        await dependencies.getCalendarTimeOffRefresher().refreshMember(
          principal.directoryId,
          { memberId: principal.userKey, email },
          {
            budgetMs: GOOGLE_CONNECT_BUDGET_MS,
            sources: ['google-calendar'],
            ...readCorrelationId(context.req.header('X-Correlation-Id')),
            // Access can end while Google answers; the read is then neither continued nor stored.
            mayRead: async () => await dependencies.readMemberEmail(principal) !== undefined,
          },
        )
      } catch (error) {
        console.warn(JSON.stringify({
          message: 'The first read of a connected Google Calendar could not be stored.',
          ...readCorrelationId(context.req.header('X-Correlation-Id')),
          error: error instanceof Error ? error.name : 'Unknown',
        }))
      }
      // The account just connected stands in when the connection cannot be read again for the answer.
      const connectedAccount = accountName === undefined || generation === undefined ? undefined : { accountName, generation }
      return context.json(await readMyCalendarTimeOff(principal, dependencies, googleAccountAnswer(context, connectedAccount)))
    })
  })

  router.delete('/api/me/calendar-time-off/google/connection', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      await dependencies.getGoogleCalendarConnection().disconnect(
        principal.directoryId,
        principal.userKey,
        Date.now() + GOOGLE_DISCONNECT_BUDGET_MS,
        readCorrelationId(context.req.header('X-Correlation-Id')),
      )
      return context.json(await readMyCalendarTimeOff(principal, dependencies, googleAccountAnswer(context)))
    })
  })

  router.patch('/api/me/calendar-time-off/entries/:entryId', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      const body = asRecord(await dependencies.readJson(context.req))
      if (typeof body.excluded !== 'boolean') {
        throw new CapacityPlanningError(400, 'InvalidRequest', 'excluded must be a boolean.')
      }
      const result = await dependencies.getMemberTimeOff().setExclusion(
        principal.directoryId,
        principal.userKey,
        readRequiredString(context.req.param('entryId'), 'Time-off entry ID'),
        { excluded: body.excluded, expectedRevision: readRequiredInteger(body.expectedRevision, 'Expected revision') },
      )
      return context.json(markConnectable(
        await showConnectedGoogleAccount(result, principal, dependencies, googleAccountAnswer(context)),
        await dependencies.getGoogleCalendarConnection().isConnectable(principal.directoryId),
      ))
    })
  })

  router.get('/api/me/availability-outlook', async (context) => {
    return await withAuthenticated(context, dependencies, async (principal) => {
      const requested = context.req.query('weekStart')
      const calendar = await readWorkspaceCalendarInput(principal, dependencies)
      const weekStart = requested ?? workspaceWeekContaining(
        localDateAfterDays(new Date(), calendar.workspaceCalendar?.timeZone ?? 'UTC', 7),
        (await readWeekStartDayInput(principal, dependencies)).weekStartDay ?? 1,
      ).from
      const [outlook, mine] = await Promise.all([
        dependencies.getCapacityPlanning().getAvailabilityOutlook({
          workspaceId: principal.directoryId,
          memberId: principal.userKey,
          weekStart,
          ...calendar,
          ...await readActiveTeamIdsInput(principal, dependencies),
        }),
        dependencies.getMemberTimeOff().getMine(principal.directoryId, principal.userKey),
      ])
      return context.json({ ...outlook, connections: (await showConnectedGoogleAccount(mine, principal, dependencies, googleAccountAnswer(context))).connections })
    })
  })

  router.post('/api/teams/:teamId/workload/requests', async (context) => {
    return await withTeam(context, dependencies, 'manager', async (principal, teamId) => {
      const body = asRecord(await dependencies.readJson(context.req))
      const projectId = readOptionalString(body.projectId)
      if (projectId) await dependencies.verifyProject(principal, teamId, projectId, 'manager')
      const result = await dependencies.getCapacityPlanning().createRequest({
        workspaceId: principal.directoryId,
        teamId,
        ...(projectId ? { projectId } : {}),
        title: readRequiredString(body.title, 'Request title'),
        ...(readOptionalString(body.role) ? { role: readOptionalString(body.role) } : {}),
        skillIds: readStringArray(body.skillIds, 'Request skills'),
        fromDate: readRequiredString(body.fromDate, 'Start date'),
        toDate: readRequiredString(body.toDate, 'End date'),
        requestedMinutes: readRequiredInteger(body.requestedMinutes, 'Requested minutes'),
        confidential: readRequiredBoolean(body.confidential, 'Confidential'),
        expectedTeamRevision: readRequiredInteger(body.expectedTeamRevision, 'Expected Team revision'),
        actorMemberId: principal.userKey,
      }, auditOptions(context, dependencies, principal, body))
      return context.json({ request: result }, 201)
    })
  })

  router.patch('/api/teams/:teamId/workload/requests/:requestId', async (context) => {
    return await withTeam(context, dependencies, 'manager', async (principal, teamId, permission) => {
      const requestId = readRequiredString(context.req.param('requestId'), 'Request ID')
      const current = await dependencies.getCapacityPlanning().getRequest(principal.directoryId, teamId, requestId)
      if (current.projectId) await dependencies.verifyProject(principal, teamId, current.projectId, 'manager')
      const visibility = await dependencies.getWorkloadVisibility(principal, teamId, permission)
      if (current.confidential && !visibility.canViewConfidential) {
        throw new CapacityPlanningError(404, 'ResourceRequestNotFound', 'The resource request was not found.')
      }
      const body = asRecord(await dependencies.readJson(context.req))
      const cancelAssignments = body.cancelAssignments === undefined
        ? undefined
        : readRequiredBoolean(body.cancelAssignments, 'Cancel assignments')
      const expectedTeamRevision = readRequiredInteger(body.expectedTeamRevision, 'Expected Team revision')
      const authorizedAssignmentIds = new Set<string>()
      if (cancelAssignments === true) {
        // Each assignment can belong to another Project or member than the request, so the cascade
        // checks every one as the single assignment PATCH would. The checks hold only for the plan
        // revision the cascade commits against, so a plan read at any other revision is refused.
        const { teamRevision, assignments } = await dependencies.getCapacityPlanning().listActiveRequestAssignments(principal.directoryId, teamId, requestId)
        if (teamRevision !== expectedTeamRevision) {
          throw new CapacityPlanningError(409, 'CapacityPlanningRevisionConflict', 'The workload plan was changed by another request.')
        }
        for (const projectId of new Set(assignments.flatMap((assignment) => assignment.projectId ? [assignment.projectId] : []))) {
          await dependencies.verifyProject(principal, teamId, projectId, 'manager')
        }
        for (const memberId of new Set(assignments.map((assignment) => assignment.memberId))) {
          await dependencies.verifyMember(principal, teamId, memberId, permission)
        }
        for (const assignment of assignments) authorizedAssignmentIds.add(assignment.id)
      }
      const access = { canViewConfidential: visibility.canViewConfidential, authorizedAssignmentIds }
      const result = await dependencies.getCapacityPlanning().updateRequest({
        workspaceId: principal.directoryId,
        teamId,
        requestId,
        ...(body.title === undefined ? {} : { title: readRequiredString(body.title, 'Request title') }),
        ...(body.role === undefined ? {} : { role: readClearableString(body.role, 'Request role') }),
        ...(body.skillIds === undefined ? {} : { skillIds: readStringArray(body.skillIds, 'Request skills') }),
        ...(body.fromDate === undefined ? {} : { fromDate: readRequiredString(body.fromDate, 'Start date') }),
        ...(body.toDate === undefined ? {} : { toDate: readRequiredString(body.toDate, 'End date') }),
        ...(body.requestedMinutes === undefined ? {} : { requestedMinutes: readRequiredInteger(body.requestedMinutes, 'Requested minutes') }),
        ...(body.confidential === undefined ? {} : { confidential: readRequiredBoolean(body.confidential, 'Confidential') }),
        ...(body.status === undefined ? {} : { status: readRequestCancelStatus(body.status) }),
        ...(cancelAssignments === undefined ? {} : { cancelAssignments }),
        expectedRevision: readRequiredInteger(body.expectedRevision, 'Expected request revision'),
        expectedTeamRevision,
        actorMemberId: principal.userKey,
      }, access, auditOptions(context, dependencies, principal, body))
      return context.json({ request: result })
    })
  })

  router.post('/api/teams/:teamId/workload/assignments', async (context) => {
    return await withTeam(context, dependencies, 'manager', async (principal, teamId, permission) => {
      const body = asRecord(await dependencies.readJson(context.req))
      const memberId = readRequiredString(body.memberId, 'Member ID')
      await dependencies.verifyMember(principal, teamId, memberId, permission)
      const canManage = await dependencies.canManageMember(principal, teamId, memberId)
      if (!canManage) throw new CapacityPlanningError(403, 'ResourceAssignmentDenied', 'Only a Team manager may assign another member.')
      const projectId = readOptionalString(body.projectId)
      if (projectId) await dependencies.verifyProject(principal, teamId, projectId, 'manager')
      const requestId = readOptionalString(body.requestId)
      const request = requestId
        ? await dependencies.getCapacityPlanning().getRequest(principal.directoryId, teamId, requestId)
        : undefined
      if (request?.projectId) await dependencies.verifyProject(principal, teamId, request.projectId, 'manager')
      const workItemId = readOptionalString(body.workItemId)
      const workItemProjectId = workItemId
        ? await dependencies.verifyWorkItem(principal, teamId, workItemId, 'manager')
        : undefined
      if (projectId && workItemProjectId && projectId !== workItemProjectId) {
        throw new CapacityPlanningError(400, 'InvalidRequest', 'The Work Item does not belong to the selected Project.')
      }
      const result = await dependencies.getCapacityPlanning().createAssignment({
        workspaceId: principal.directoryId,
        teamId,
        ...(requestId ? { requestId } : {}),
        ...((projectId ?? workItemProjectId) ? { projectId: projectId ?? workItemProjectId } : {}),
        ...(workItemId ? { workItemId } : {}),
        ...(readOptionalString(body.cycleId) ? { cycleId: readOptionalString(body.cycleId) } : {}),
        ...(readOptionalString(body.recurringWorkId) ? { recurringWorkId: readOptionalString(body.recurringWorkId) } : {}),
        memberId,
        ...(readOptionalString(body.role) ? { role: readOptionalString(body.role) } : {}),
        skillIds: readStringArray(body.skillIds, 'Assignment skills'),
        fromDate: readRequiredString(body.fromDate, 'Start date'),
        toDate: readRequiredString(body.toDate, 'End date'),
        allocationMinutes: readRequiredInteger(body.allocationMinutes, 'Allocation minutes'),
        plannedEffortMinutes: readRequiredInteger(body.plannedEffortMinutes, 'Planned effort minutes'),
        confidential: readRequiredBoolean(body.confidential, 'Confidential'),
        status: readAssignmentStatus(body.status),
        expectedTeamRevision: readRequiredInteger(body.expectedTeamRevision, 'Expected Team revision'),
        actorMemberId: principal.userKey,
      }, auditOptions(context, dependencies, principal, body))
      return context.json({ assignment: result }, 201)
    })
  })

  router.patch('/api/teams/:teamId/workload/assignments/:assignmentId', async (context) => {
    return await withTeam(context, dependencies, 'manager', async (principal, teamId, permission) => {
      const body = asRecord(await dependencies.readJson(context.req))
      const assignmentId = readRequiredString(context.req.param('assignmentId'), 'Assignment ID')
      const current = await dependencies.getCapacityPlanning().getAssignment(principal.directoryId, teamId, assignmentId)
      if (current.projectId) await dependencies.verifyProject(principal, teamId, current.projectId, 'manager')
      await dependencies.verifyMember(principal, teamId, current.memberId, permission)
      const nextMemberId = readOptionalString(body.memberId)
      if (nextMemberId) await dependencies.verifyMember(principal, teamId, nextMemberId, permission)
      const result = await dependencies.getCapacityPlanning().updateAssignment({
        workspaceId: principal.directoryId,
        teamId,
        assignmentId,
        ...(nextMemberId ? { memberId: nextMemberId } : {}),
        ...(readOptionalString(body.fromDate) ? { fromDate: readOptionalString(body.fromDate) } : {}),
        ...(readOptionalString(body.toDate) ? { toDate: readOptionalString(body.toDate) } : {}),
        ...(body.allocationMinutes === undefined ? {} : { allocationMinutes: readRequiredInteger(body.allocationMinutes, 'Allocation minutes') }),
        ...(body.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: readRequiredInteger(body.plannedEffortMinutes, 'Planned effort minutes') }),
        ...(body.status === undefined ? {} : { status: readAssignmentStatus(body.status) }),
        expectedRevision: readRequiredInteger(body.expectedRevision, 'Expected assignment revision'),
        expectedTeamRevision: readRequiredInteger(body.expectedTeamRevision, 'Expected Team revision'),
        actorMemberId: principal.userKey,
      }, auditOptions(context, dependencies, principal, body))
      return context.json({ assignment: result })
    })
  })

  router.post('/api/teams/:teamId/workload/what-if', async (context) => {
    return await withTeam(context, dependencies, 'manager', async (principal, teamId, permission) => {
      const body = asRecord(await dependencies.readJson(context.req))
      const memberId = readRequiredString(body.memberId, 'Member ID')
      await dependencies.verifyMember(principal, teamId, memberId, permission)
      const visibility = await dependencies.getWorkloadVisibility(principal, teamId, permission)
      const result = await dependencies.getCapacityPlanning().whatIf({
        workspaceId: principal.directoryId,
        teamId,
        fromDate: readRequiredString(body.fromDate, 'Snapshot start date'),
        toDate: readRequiredString(body.toDate, 'Snapshot end date'),
        granularity: readGranularity(readOptionalString(body.granularity)),
        memberId,
        assignmentId: readOptionalString(body.assignmentId),
        assignmentFromDate: readRequiredString(body.assignmentFromDate, 'Assignment start date'),
        assignmentToDate: readRequiredString(body.assignmentToDate, 'Assignment end date'),
        allocationMinutes: readRequiredInteger(body.allocationMinutes, 'Allocation minutes'),
        plannedEffortMinutes: readRequiredInteger(body.plannedEffortMinutes, 'Planned effort minutes'),
        viewerMemberId: principal.userKey,
        ...(visibility.visibleMemberIds ? { visibleMemberIds: visibility.visibleMemberIds } : {}),
        ...(visibility.visibleProjectIds ? { visibleProjectIds: visibility.visibleProjectIds } : {}),
        canViewConfidential: visibility.canViewConfidential,
        ...await readWorkspaceCalendarInput(principal, dependencies),
        ...await readActiveTeamIdsInput(principal, dependencies),
        ...await readWeekStartDayInput(principal, dependencies),
      })
      return context.json(result)
    })
  })

  return router
}


/**
 * Creates the audit options passed to a workload mutation.
 *
 * @param context - Hono request context.
 * @param dependencies - Router dependencies.
 * @param principal - Authenticated caller.
 * @param body - Parsed request body recorded in the audit fingerprint.
 * @returns Mutation options with the audit context, when audit is configured.
 */
function auditOptions<Principal extends CapacityPlanningPrincipal>(
  context: Context,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
  principal: Principal,
  body: unknown,
): { auditContext?: MutationAuditContext } {
  const auditContext = dependencies.createAuditContext?.(context, principal, body)
  return auditContext ? { auditContext } : {}
}

/**
 * Reads the member's calendar time off as every endpoint answers it.
 *
 * @param principal - Authenticated caller.
 * @param dependencies - Router dependencies.
 * @param answer - How the Google account is shown when it cannot be read (see {@link GoogleAccountAnswer}).
 * @returns The member's calendar time off.
 */
async function readMyCalendarTimeOff<Principal extends CapacityPlanningPrincipal>(
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
  answer: GoogleAccountAnswer,
): Promise<MyCalendarTimeOff> {
  const [{ mine, forgottenGeneration }, connectable] = await Promise.all([
    dependencies.getMemberTimeOff().getMineWithForgotten(principal.directoryId, principal.userKey),
    dependencies.getGoogleCalendarConnection().isConnectable(principal.directoryId),
  ])
  return markConnectable(await showConnectedGoogleAccount(mine, principal, dependencies, answer, forgottenGeneration['google-calendar']), connectable)
}

/** How an answer shows the member's Google account when the connection cannot be read for it. */
interface GoogleAccountAnswer {
  /** Correlation ID of the request, for the warning logged when the connection cannot be read. */
  readonly correlationId?: string
  /**
   * Google account just connected, shown when the connection cannot be read again unless the
   * member's time off shows it was disconnected since.
   */
  readonly connectedAccount?: ConnectedGoogleAccount
}

/** Google account a connection just saved. */
interface ConnectedGoogleAccount {
  /** Calendar name of the account. */
  readonly accountName: string
  /** Connection generation of the account. */
  readonly generation: number
}

/**
 * Reads how an answer shows the member's Google account, from the request.
 *
 * @param context - Request context.
 * @param connectedAccount - Google account just connected, if any.
 * @returns The request's correlation ID and the account just connected.
 */
function googleAccountAnswer(context: Context, connectedAccount?: ConnectedGoogleAccount): GoogleAccountAnswer {
  return {
    ...readCorrelationId(context.req.header('X-Correlation-Id')),
    ...(connectedAccount === undefined ? {} : { connectedAccount }),
  }
}

/**
 * Shows a connected Google account for which no read is stored as a failed read of it, in every
 * answer that carries the member's calendars. Nothing is written, so a disconnect sent meanwhile is
 * not undone; the account is read after the stored reads, so one disconnected meanwhile shows as not
 * connected.
 *
 * @param mine - The member's calendar time off as stored.
 * @param principal - Authenticated caller.
 * @param dependencies - Router dependencies.
 * @param answer - How the Google account is shown when it cannot be read (see {@link GoogleAccountAnswer}).
 * @param forgottenGeneration - Newest Google generation the stored time off forgot, from the same
 *   read as `mine`, if any.
 * @returns The same value, with Google shown as failed when an account is connected but not read.
 */
async function showConnectedGoogleAccount<Principal extends CapacityPlanningPrincipal>(
  mine: MyCalendarTimeOff,
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
  answer: GoogleAccountAnswer,
  forgottenGeneration?: number,
): Promise<MyCalendarTimeOff> {
  const google = mine.connections.find((entry) => entry.source === 'google-calendar')
  if (google?.status !== 'not-connected') return mine
  let accountName: string | undefined
  try {
    accountName = (await dependencies.getGoogleCalendarConnection().readConnectedAccount(principal.directoryId, principal.userKey))?.accountName
  } catch (error) {
    // The stored calendars are still answered; only a connection just completed is shown from what it returned.
    console.warn(JSON.stringify({
      message: 'The Google Calendar connection could not be read for the answer.',
      ...(answer.correlationId === undefined ? {} : { correlationId: answer.correlationId }),
      error: error instanceof Error ? error.name : 'Unknown',
    }))
    accountName = await connectedAccountStillShown(principal, dependencies, answer, forgottenGeneration)
  }
  return accountName === undefined ? mine : markFirstReadFailed(mine, accountName)
}

/**
 * Reads whether the account a connection just saved is still shown when the connection cannot be
 * read again: a disconnect since then fenced its generation in the member's time off, and the
 * account is then shown as not connected. Nothing is written.
 *
 * @param principal - Authenticated caller.
 * @param dependencies - Router dependencies.
 * @param answer - How the Google account is shown when it cannot be read.
 * @param forgottenGeneration - Newest Google generation forgotten in the time off read for the
 *   answer, if any; when it already fences the account, the time off is not read again.
 * @returns The calendar name to show, or `undefined` when no account was just connected or it was
 * disconnected since.
 */
async function connectedAccountStillShown<Principal extends CapacityPlanningPrincipal>(
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
  answer: GoogleAccountAnswer,
  forgottenGeneration: number | undefined,
): Promise<string | undefined> {
  const connected = answer.connectedAccount
  if (!connected) return undefined
  if (forgottenGeneration !== undefined && forgottenGeneration >= connected.generation) return undefined
  let forgotten: number | undefined
  try {
    forgotten = await dependencies.getMemberTimeOff().readForgottenGeneration(principal.directoryId, principal.userKey, 'google-calendar')
  } catch (error) {
    // Unknown whether a disconnect followed: the account just saved is still shown, as before.
    console.warn(JSON.stringify({
      message: 'The calendar time off could not be read to check a Google Calendar just connected.',
      ...(answer.correlationId === undefined ? {} : { correlationId: answer.correlationId }),
      error: error instanceof Error ? error.name : 'Unknown',
    }))
    return connected.accountName
  }
  return forgotten !== undefined && forgotten >= connected.generation ? undefined : connected.accountName
}

/**
 * Shows a connected Google Calendar for which no read is stored, such as one whose first read
 * failed, as a failed read of that account rather than as not connected.
 *
 * @param mine - The member's calendar time off.
 * @param accountName - Calendar name of the account connected now.
 * @returns The same value with Google Calendar shown as failed when nothing was stored for it.
 */
function markFirstReadFailed(mine: MyCalendarTimeOff, accountName: string): MyCalendarTimeOff {
  return {
    ...mine,
    connections: mine.connections.map((connection) =>
      connection.source === 'google-calendar' && connection.status === 'not-connected'
        ? { ...connection, status: 'failed', accountName }
        : connection),
  }
}

/**
 * Reads the correlation ID the common middleware put on the request, for a log line.
 *
 * @param header - Value of the `X-Correlation-Id` request header.
 * @returns The correlation ID, or nothing when the header is empty.
 */
function readCorrelationId(header: string | undefined): { correlationId?: string } {
  const correlationId = header?.trim()
  return correlationId ? { correlationId } : {}
}

/**
 * Marks the member-connected calendars the member can connect now.
 *
 * @param mine - The member's calendar time off.
 * @param connectable - Whether Google Calendar can be connected in the Workspace.
 * @returns The same value with `connectable` set on Google Calendar when it can be connected.
 */
function markConnectable(mine: MyCalendarTimeOff, connectable: boolean): MyCalendarTimeOff {
  if (!connectable) return mine
  return {
    ...mine,
    connections: mine.connections.map((connection) =>
      connection.source === 'google-calendar' ? { ...connection, connectable: true } : connection),
  }
}

/**
 * Reads the mail address of the principal's active membership.
 *
 * @param principal - Authenticated caller.
 * @param dependencies - Router dependencies.
 * @returns The address.
 * @throws CapacityPlanningError 403 when the membership is not active.
 */
async function requireMemberEmail<Principal extends CapacityPlanningPrincipal>(
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
): Promise<string> {
  const email = await dependencies.readMemberEmail(principal)
  if (!email) throw new CapacityPlanningError(403, 'WorkspaceMembershipRequired', 'An active Workspace membership is required.')
  return email
}

/**
 * Reads a state or code Google returned.
 *
 * @param value - Untrusted value.
 * @returns The value, or `undefined` when it is missing, empty, or too long.
 */
function readCallbackValue(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= GOOGLE_CALLBACK_VALUE_MAX_LENGTH ? value : undefined
}

/**
 * Reads the Teams that are not archived as optional snapshot input.
 *
 * @param principal - Authenticated caller.
 * @param dependencies - Router dependencies.
 * @returns `activeTeamIds` when the dependency is configured, otherwise nothing.
 */
async function readActiveTeamIdsInput<Principal extends CapacityPlanningPrincipal>(
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
): Promise<{ activeTeamIds?: ReadonlySet<string> }> {
  return dependencies.listActiveTeamIds ? { activeTeamIds: await dependencies.listActiveTeamIds(principal) } : {}
}

/**
 * Reads the Workspace calendar a workload read passes to inheriting profiles.
 *
 * @param principal - Authenticated member whose Workspace is read.
 * @param dependencies - Router dependencies.
 * @returns The `workspaceCalendar` snapshot field, or nothing when the router has no reader.
 */
async function readWorkspaceCalendarInput<Principal extends CapacityPlanningPrincipal>(
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
): Promise<{ workspaceCalendar?: WorkItemScheduleCalendarPolicy }> {
  if (!dependencies.readWorkspaceCalendar) return {}
  return { workspaceCalendar: await dependencies.readWorkspaceCalendar(principal) }
}

/**
 * Returns the local date a number of days after an instant, in a time zone.
 *
 * @param now - Current instant.
 * @param timeZone - IANA time zone.
 * @param days - Days to add to the local date.
 * @returns The local date in `YYYY-MM-DD` form.
 */
function localDateAfterDays(now: Date, timeZone: string, days: number): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const date = new Date(`${today}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/**
 * Reads the Workspace week start a workload read buckets weeks by.
 *
 * @param principal - Authenticated member whose Workspace is read.
 * @param dependencies - Router dependencies.
 * @returns The `weekStartDay` snapshot field, or nothing when the router has no reader.
 */
async function readWeekStartDayInput<Principal extends CapacityPlanningPrincipal>(
  principal: Principal,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
): Promise<{ weekStartDay?: WorkspaceWeekStartDay }> {
  if (!dependencies.readWeekStartDay) return {}
  return { weekStartDay: await dependencies.readWeekStartDay(principal) }
}

/**
 * Reads the optional calendar source of a profile update.
 *
 * @param value - Untrusted `calendarSource` field.
 * @returns The calendar source, or undefined when the field is missing.
 * @throws CapacityPlanningError When the field names no calendar source.
 */
function readCalendarSource(value: unknown): WorkloadCalendarSource | undefined {
  if (value === undefined) return undefined
  if (!isWorkloadCalendarSource(value)) {
    throw new CapacityPlanningError(400, 'InvalidCalendarSource', 'Calendar source must be workspace or custom.')
  }
  return value
}

/** Runs an operation after bearer authentication. */
async function withAuthenticated<Principal extends CapacityPlanningPrincipal>(
  context: Context,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
  operation: (principal: Principal) => Promise<Response>,
): Promise<Response> {
  const accessToken = dependencies.readBearerAccessToken(context)
  if (!accessToken) return context.json({ message: 'Bearer token is required.' }, 401)
  try {
    return await operation(await dependencies.authenticate(accessToken, context))
  } catch (error) {
    return dependencies.mapError(context, error)
  }
}

/** Runs an operation after bearer authentication and Team authorization. */
async function withTeam<Principal extends CapacityPlanningPrincipal>(
  context: Context,
  dependencies: CapacityPlanningRouterDependencies<Principal>,
  minimum: 'viewer' | 'member' | 'manager',
  operation: (principal: Principal, teamId: string, permission: CapacityPlanningTeamPermission) => Promise<Response>,
): Promise<Response> {
  return await withAuthenticated(context, dependencies, async (principal) => {
    const teamId = readRequiredString(context.req.param('teamId'), 'Team ID')
    const permission = await dependencies.requireTeamPermission(principal, teamId, minimum)
    return await operation(principal, teamId, permission)
  })
}

/** Converts unknown JSON into a record. */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/** Checks whether a value is a non-array object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads a required string. */
function readRequiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new CapacityPlanningError(400, 'InvalidRequest', `${label} is required.`)
  return value.trim()
}

/** Reads an optional string. */
function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** Reads a string that may be empty to clear an optional value. */
function readClearableString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new CapacityPlanningError(400, 'InvalidRequest', `${label} must be a string.`)
  return value.trim()
}

/** Reads a required query value. */
function readRequiredQuery(context: Context, name: string): string {
  return readRequiredString(context.req.query(name), name)
}

/** Reads a non-negative safe integer. */
function readRequiredInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new CapacityPlanningError(400, 'InvalidRequest', `${label} must be a non-negative integer.`)
  return value
}

/** Reads a required boolean. */
function readRequiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new CapacityPlanningError(400, 'InvalidRequest', `${label} must be a boolean.`)
  return value
}

/** Reads a bounded string array. */
function readStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new CapacityPlanningError(400, 'InvalidRequest', `${label} must be an array of strings.`)
  return value.map((entry) => entry.trim()).filter(Boolean)
}

/** Reads and validates a working schedule shape. */
function readWorkingSchedule(value: unknown): WorkingSchedule {
  if (!isRecord(value)) throw new CapacityPlanningError(400, 'InvalidRequest', 'schedule is required.')
  const readDay = (dayValue: unknown): WorkingScheduleDay => {
    if (!isRecord(dayValue) || typeof dayValue.enabled !== 'boolean' || typeof dayValue.minutes !== 'number') {
      throw new CapacityPlanningError(400, 'InvalidRequest', 'schedule contains an invalid weekday.')
    }
    return { enabled: dayValue.enabled, minutes: dayValue.minutes }
  }
  return {
    monday: readDay(value.monday),
    tuesday: readDay(value.tuesday),
    wednesday: readDay(value.wednesday),
    thursday: readDay(value.thursday),
    friday: readDay(value.friday),
    saturday: readDay(value.saturday),
    sunday: readDay(value.sunday),
  }
}

/** Reads holiday values. */
function readHolidays(value: unknown): Array<{ date: string; label?: string }> {
  if (!Array.isArray(value)) throw new CapacityPlanningError(400, 'InvalidRequest', 'holidays must be an array.')
  return value.map((entry) => {
    if (!isRecord(entry)) throw new CapacityPlanningError(400, 'InvalidRequest', 'holiday is invalid.')
    return {
      date: readRequiredString(entry.date, 'Holiday date'),
      ...(readOptionalString(entry.label) ? { label: readOptionalString(entry.label) } : {}),
    }
  })
}

/** Reads the supported workload granularity. */
function readGranularity(value: string | undefined): CapacityPlanningGranularity {
  if (value === 'day' || value === 'week' || value === 'month') return value
  throw new CapacityPlanningError(400, 'InvalidGranularity', 'granularity must be day, week, or month.')
}

/** Reads an assignment lifecycle state. */
function readAssignmentStatus(value: unknown): ResourceAssignmentStatus {
  if (value === 'tentative' || value === 'confirmed' || value === 'canceled') return value
  throw new CapacityPlanningError(400, 'InvalidRequest', 'assignment status is invalid.')
}


/** Reads the only request status a client may set; fill states are derived from assignments. */
function readRequestCancelStatus(value: unknown): 'canceled' {
  if (value === 'canceled') return value
  throw new CapacityPlanningError(400, 'InvalidRequest', 'request status may only be set to canceled.')
}
