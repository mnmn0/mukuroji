import { createHash } from 'node:crypto'
import {
  isWeeklyReportDate,
  toWorkspaceLocalDate,
  workspaceWeekContaining,
  type WorkspaceCalendarSettings,
} from '@mukuroji/contracts'
import type { Context, Hono } from 'hono'
import { ProjectDataError } from '../../modules/directory'
import {
  createWeeklyReportTemplateUseCase,
  listWeeklyReportTemplatesUseCase,
  publishWeeklyReportTemplateUseCase,
  readMemberWeeklyReportFormsUseCase,
  readProjectWeeklyReportFormUseCase,
  saveProjectWeeklyReportFormUseCase,
} from '../../modules/project-weekly-report-forms'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { readBearerAccessToken, readJson } from '../shared/http'
import { createPlanningCallerAuthorizationConditionChecks } from '../shared/planning-access'
import {
  canAccessAssignedProject,
  canWorkspaceBusinessWrite,
  createApiMutationContext,
  hasEnterprisePermissionAtResource,
  hasEnterprisePermissionAtWorkspace,
  requireTeamPermission,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessRead,
  requireWorkspaceBusinessWrite,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { readWorkspaceCalendarSettingsOf } from '../shared/workspace-calendar'

/**
 * Registers the Project weekly report form and Workspace template endpoints (ADR 0131).
 *
 * A Project viewer reads the form, and a manager of the Project or of the Team changes it; a
 * change applies from the next Workspace week. Templates are Workspace administration, and a
 * manager copies one into a Project form. Every member reads the forms of their own Projects for
 * one week, which is what the weekly report screen asks them to fill.
 *
 * @param routeApp - Hono app the routes are added to.
 */
export function registerProjectWeeklyReportFormRoutes(routeApp: Hono): void {
  /** Returns the form in force this week for one Project, with any change waiting for next week. */
  routeApp.get('/api/teams/:teamId/projects/:projectId/weekly-report-form', async (c) => {
    return await withPrincipal(c, async (principal) => {
      requireWorkspaceBusinessRead(principal)
      const { teamId, projectId } = readProjectRoute(c)
      await requireProjectRead(principal, teamId, projectId)
      const { weekStart } = await readWorkspaceWeek(principal, new Date())
      return c.json(await readProjectWeeklyReportFormUseCase(
        workItemDependencies.projectWeeklyReportForms,
        { workspaceId: principal.directoryId, teamId, projectId },
        weekStart,
        { canEdit: await canManageProjectWeeklyReportForm(principal, teamId, projectId) },
      ))
    })
  })

  /** Replaces the Project's form with a new version, in force from the next Workspace week. */
  routeApp.put('/api/teams/:teamId/projects/:projectId/weekly-report-form', async (c) => {
    return await withPrincipal(c, async (principal) => {
      requireWorkspaceBusinessWrite(principal)
      const { teamId, projectId } = readProjectRoute(c)
      await requireProjectRead(principal, teamId, projectId)
      if (!await canManageProjectWeeklyReportForm(principal, teamId, projectId)) {
        throw new ProjectDataError(
          403,
          'WeeklyReportFormForbidden',
          'Only a manager of the Project or of its Team can change the weekly report form.',
        )
      }
      // One instant decides this week, the next week, and the mutation time of the save.
      const now = new Date()
      const { calendar, weekStart, nextWeekStart } = await readWorkspaceWeek(principal, now)
      const body = await readJson<unknown>(c.req)
      return c.json(await saveProjectWeeklyReportFormUseCase(
        workItemDependencies.projectWeeklyReportForms,
        { workspaceId: principal.directoryId, teamId, projectId },
        body,
        {
          now: now.toISOString(),
          weekStart,
          nextWeekStart,
          readCurrentWeekStart: () => currentWeekStart(calendar, new Date()),
          updatedBy: principal.userKey,
          callerAuthorization: await createCallerAuthorization(principal, teamId, projectId),
          auditContext: createApiMutationContext(c, principal, body),
        },
      ))
    })
  })

  /** Returns the form in force for one week in each Project of the Team the caller belongs to. */
  routeApp.get('/api/teams/:teamId/weekly-report-forms', async (c) => {
    return await withPrincipal(c, async (principal) => {
      requireWorkspaceBusinessRead(principal)
      const teamId = readTeamId(c)
      const calendar = await readWorkspaceCalendarSettingsOf(principal.directoryId)
      const weekStart = readRequestedWeek(c.req.query('week'), calendar)
      const projectIds = await listOwnProjectIds(principal, teamId)
      return c.json(await readMemberWeeklyReportFormsUseCase(
        workItemDependencies.projectWeeklyReportForms,
        { workspaceId: principal.directoryId, teamId },
        projectIds,
        weekStart,
      ))
    })
  })

  /** Lists the Workspace's weekly report templates, which a Project manager may copy. */
  routeApp.get('/api/weekly-report-templates', async (c) => {
    return await withPrincipal(c, async (principal) => {
      requireWorkspaceBusinessRead(principal)
      return c.json(await listWeeklyReportTemplatesUseCase(
        workItemDependencies.projectWeeklyReportForms,
        { workspaceId: principal.directoryId },
        { canEdit: canAdministerTemplates(principal) },
      ))
    })
  })

  /** Creates one Workspace weekly report template at version 1. */
  routeApp.post('/api/weekly-report-templates', async (c) => {
    return await withPrincipal(c, async (principal) => {
      requireWorkspaceBusinessWrite(principal)
      requireWorkspaceAdministration(principal)
      const body = await readJson<unknown>(c.req)
      const auditContext = createApiMutationContext(c, principal, body)
      return c.json(await createWeeklyReportTemplateUseCase(
        workItemDependencies.projectWeeklyReportForms,
        { workspaceId: principal.directoryId },
        body,
        {
          now: new Date().toISOString(),
          templateId: createTemplateId(principal.directoryId, auditContext.actor.id, auditContext.idempotencyKeyHash),
          creationFingerprint: auditContext.requestFingerprint,
          publishedBy: principal.userKey,
          callerAuthorization: createWorkspaceCallerAuthorization(principal),
          auditContext,
        },
      ), 201)
    })
  })

  /** Publishes the next version of one Workspace weekly report template. */
  routeApp.put('/api/weekly-report-templates/:templateId', async (c) => {
    return await withPrincipal(c, async (principal) => {
      requireWorkspaceBusinessWrite(principal)
      requireWorkspaceAdministration(principal)
      const templateId = c.req.param('templateId')?.trim()
      if (!templateId) {
        throw new ProjectDataError(400, 'InvalidWeeklyReportForm', 'Template ID is required.')
      }
      const body = await readJson<unknown>(c.req)
      return c.json(await publishWeeklyReportTemplateUseCase(
        workItemDependencies.projectWeeklyReportForms,
        { workspaceId: principal.directoryId },
        templateId,
        body,
        {
          now: new Date().toISOString(),
          publishedBy: principal.userKey,
          callerAuthorization: createWorkspaceCallerAuthorization(principal),
          auditContext: createApiMutationContext(c, principal, body),
        },
      ))
    })
  })
}

/**
 * Authenticates the request and maps failures to responses.
 *
 * @param c - Hono request context.
 * @param operation - Work run with the authenticated principal.
 * @returns The operation response or the error response.
 */
async function withPrincipal(c: Context, operation: (principal: WorkspacePrincipal) => Promise<Response>) {
  const accessToken = readBearerAccessToken(c)
  if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
  try {
    const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
    return await operation(principal)
  } catch (error) {
    return toWeeklyReportFormErrorResponse(c, error)
  }
}

/**
 * Reads and trims the Team identifier of a route.
 *
 * @param c - Hono request context.
 * @returns The Team ID.
 * @throws ProjectDataError 400 when it is missing.
 */
function readTeamId(c: Context) {
  const teamId = c.req.param('teamId')?.trim()
  if (!teamId) throw new ProjectDataError(400, 'InvalidWeeklyReportForm', 'Team ID is required.')
  return teamId
}

/**
 * Reads and trims the Team and Project identifiers of a route.
 *
 * @param c - Hono request context.
 * @returns The route identifiers.
 * @throws ProjectDataError 400 when either identifier is missing.
 */
function readProjectRoute(c: Context) {
  const projectId = c.req.param('projectId')?.trim()
  if (!projectId) {
    throw new ProjectDataError(400, 'InvalidWeeklyReportForm', 'Team ID and Project ID are required.')
  }
  return { teamId: readTeamId(c), projectId }
}

/**
 * Adds days to a `YYYY-MM-DD` date.
 *
 * @param date - Calendar date.
 * @param days - Days to add.
 * @returns The shifted date.
 */
function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

/**
 * Reads the Workspace week the request is made in, and the week a change applies from.
 *
 * The week follows the Workspace calendar: today is read in the Workspace time zone and the week
 * starts on the Workspace week start day, the same rule the weekly report screens use, so a
 * form's `effectiveFromWeek` matches the `weekStart` of the reports that answer it.
 *
 * @param principal - Authenticated principal.
 * @param at - Instant the week is read at.
 * @returns The Workspace calendar, this week's first day, and the next week's first day.
 */
async function readWorkspaceWeek(principal: WorkspacePrincipal, at: Date) {
  const calendar = await readWorkspaceCalendarSettingsOf(principal.directoryId)
  const weekStart = currentWeekStart(calendar, at)
  return { calendar, weekStart, nextWeekStart: addDays(weekStart, 7) }
}

/**
 * Reads the first day of the Workspace's current week.
 *
 * @param principal - Authenticated principal.
 * @returns The week start as `YYYY-MM-DD`.
 */
export async function readCurrentWorkspaceWeekStart(principal: WorkspacePrincipal): Promise<string> {
  return currentWeekStart(await readWorkspaceCalendarSettingsOf(principal.directoryId), new Date())
}

/**
 * Reads the first day of the Workspace week that contains an instant's Workspace-local day.
 *
 * @param calendar - Workspace calendar settings.
 * @param at - Instant whose week is read.
 * @returns The week start as `YYYY-MM-DD`.
 */
function currentWeekStart(calendar: WorkspaceCalendarSettings, at: Date) {
  return workspaceWeekContaining(toWorkspaceLocalDate(at, calendar.timeZone), calendar.weekStartDay).from
}

/**
 * Reads the week a member's form list was asked for, defaulting to the Workspace's current week.
 *
 * @param week - Untrusted `week` query value.
 * @param calendar - Workspace calendar settings.
 * @returns The first day of the requested week as `YYYY-MM-DD`.
 * @throws ProjectDataError 400 for an invalid date, a date that does not start a Workspace week,
 *   or a week more than one week ahead.
 */
function readRequestedWeek(week: string | undefined, calendar: WorkspaceCalendarSettings) {
  const current = currentWeekStart(calendar, new Date())
  if (week === undefined) return current
  if (!isWeeklyReportDate(week)) {
    throw new ProjectDataError(400, 'InvalidWeeklyReportForm', 'The week must be a YYYY-MM-DD date.')
  }
  // A week is named by its first day, which the response echoes and the forms are keyed by.
  if (workspaceWeekContaining(week, calendar.weekStartDay).from !== week) {
    throw new ProjectDataError(400, 'InvalidWeeklyReportForm', 'The week must be the first day of a Workspace week.')
  }
  // The questions of a week that has not been reached yet are not decided, because a manager may
  // still change them; one week ahead covers a client that already shows next week.
  if (week > addDays(current, 7)) {
    throw new ProjectDataError(400, 'InvalidWeeklyReportForm', 'The weekly report form of a later week is not decided yet.')
  }
  return week
}

/**
 * Requires the Project to belong to the Team and the principal to see it.
 *
 * A Project outside the Team and a Project the principal may not see both answer 404, so the
 * response does not reveal which Projects exist.
 *
 * @param principal - Authenticated principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @throws ProjectDataError 404 when the Project is not visible in the Team.
 */
async function requireProjectRead(principal: WorkspacePrincipal, teamId: string, projectId: string) {
  if (canAdministerTemplates(principal)) {
    await requireProjectInTeam(principal, teamId, projectId)
    return
  }
  const context = await requireTeamPermission(principal, teamId, 'viewer')
  const inTeam = context.team.projects.some((project) => project.id === projectId)
  if (!inTeam || !canAccessAssignedProject(principal, context, projectId, 'viewer')) {
    throw new ProjectDataError(404, 'ProjectNotFound', `Project "${projectId}" was not found.`)
  }
}

/**
 * Requires the Project to belong to an existing Team of the Workspace, without checking the
 * principal's own Project access. A Workspace administrator edits any Project's form (ADR 0131)
 * even when they are not a member of the Project.
 *
 * @param principal - Authenticated principal whose Workspace directory is read.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @throws ProjectDataError 404 when the Team or the Project does not exist.
 */
async function requireProjectInTeam(principal: WorkspacePrincipal, teamId: string, projectId: string) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja')
  const team = directory.teams.find((candidate) => candidate.id === teamId)
  if (!team) throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
  if (!team.projects.some((project) => project.id === projectId)) {
    throw new ProjectDataError(404, 'ProjectNotFound', `Project "${projectId}" was not found.`)
  }
}

/**
 * Lists the Projects of the Team the principal belongs to as a member, whose weekly report
 * questions the principal is asked to fill.
 *
 * The Team context is read at viewer level, so the Team's existence and visibility are checked
 * first. Its synthesized Project roles cannot tell a member from a viewer for an Enterprise
 * principal, whose Project roles follow the route's `projects.read`, so an Enterprise principal
 * is checked for `projects.write` at each Project instead. Other principals keep their stored
 * Project roles in the context.
 *
 * @param principal - Authenticated principal.
 * @param teamId - Team whose Projects are listed.
 * @returns IDs of the Projects the principal is a member of, in directory order.
 * @throws ProjectDataError 404 when the Team does not exist, or 403 when it is not visible.
 */
export async function listOwnProjectIds(principal: WorkspacePrincipal, teamId: string): Promise<string[]> {
  const context = await requireTeamPermission(principal, teamId, 'viewer')
  const projectIds = context.team.projects.map((project) => project.id)
  if (principal.enterprisePermissions !== undefined) {
    return projectIds.filter((projectId) =>
      hasEnterprisePermissionAtResource(principal, 'projects.write', {
        workspaceId: principal.directoryId,
        kind: 'project',
        targetId: projectId,
        parentTeamId: teamId,
      }))
  }
  return projectIds.filter((projectId) => canAccessAssignedProject(principal, context, projectId, 'member'))
}

/**
 * Tells whether the principal may change a Project's weekly report form: a writable Workspace
 * session and manager access to the Project, which a Team manager and a Workspace administrator
 * also have. An Enterprise principal needs `projects.manage` at the Project.
 *
 * @param principal - Authenticated principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns Whether the principal may change the form.
 */
async function canManageProjectWeeklyReportForm(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
) {
  if (!canWorkspaceBusinessWrite(principal)) return false
  if (principal.enterprisePermissions !== undefined) {
    return hasEnterprisePermissionAtResource(principal, 'projects.manage', {
      workspaceId: principal.directoryId,
      kind: 'project',
      targetId: projectId,
      parentTeamId: teamId,
    })
  }
  if (canAdministerTemplates(principal)) return true
  try {
    const context = await requireTeamPermission(principal, teamId, 'manager')
    return canAccessAssignedProject(principal, context, projectId, 'manager')
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 403) return false
    throw error
  }
}

/**
 * Tells whether the principal administers the Workspace, which owns the templates.
 *
 * The current request may be a read, so an Enterprise principal is evaluated for
 * `workspace.manage` at the Workspace rather than trusting the route's own authorization.
 *
 * @param principal - Authenticated principal.
 * @returns Whether the principal may create and publish templates.
 */
function canAdministerTemplates(principal: WorkspacePrincipal) {
  if (!canWorkspaceBusinessWrite(principal)) return false
  if (principal.enterprisePermissions !== undefined) {
    return hasEnterprisePermissionAtWorkspace(principal, 'workspace.manage')
  }
  return principal.workspaceRole === 'owner' || principal.workspaceRole === 'admin'
}

/**
 * Builds the commit-time fences that fail a form write when the caller lost access or the Team
 * or Project was archived after the request was authorized.
 *
 * @param principal - Authenticated principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose form is changed.
 * @returns The condition checks.
 * @throws ProjectDataError 503 when the directory cannot build the active-reference fences.
 */
async function createCallerAuthorization(principal: WorkspacePrincipal, teamId: string, projectId: string) {
  const { projectDirectory } = workspaceDependencies
  if (!projectDirectory.createActiveReferenceConditionChecks) {
    throw new ProjectDataError(
      503,
      'WeeklyReportFormAuthorizationUnavailable',
      'Project access cannot be verified.',
    )
  }
  return [
    ...createWorkspaceCallerAuthorization(principal),
    ...await projectDirectory.createActiveReferenceConditionChecks(principal.directoryId, teamId, projectId),
  ]
}

/**
 * Builds the commit-time fences of a Workspace-wide write: the caller's membership row at the
 * version read for this request, and the Workspace control revision for Enterprise principals.
 *
 * @param principal - Authenticated principal.
 * @returns The condition checks.
 */
function createWorkspaceCallerAuthorization(principal: WorkspacePrincipal) {
  return createPlanningCallerAuthorizationConditionChecks(
    principal,
    [],
    principal.principalKind !== 'service-account',
  )
}

/**
 * Derives the ID of a new template from the request's idempotency key, so a retried request
 * finds the template it already created instead of adding a second one.
 *
 * @param workspaceId - Workspace directory ID.
 * @param actorId - Requesting actor.
 * @param idempotencyKeyHash - Hash of the request's idempotency key.
 * @returns A 32-character hexadecimal template ID.
 */
function createTemplateId(workspaceId: string, actorId: string, idempotencyKeyHash: string) {
  return createHash('sha256')
    .update(JSON.stringify(['weekly-report-template', workspaceId, actorId, idempotencyKeyHash]))
    .digest('hex')
    .slice(0, 32)
}

/**
 * Converts a weekly report form failure to an HTTP response.
 *
 * @param c - Hono request context.
 * @param error - Thrown error.
 * @returns The response.
 */
function toWeeklyReportFormErrorResponse(c: Context, error: unknown) {
  if (
    error instanceof ProjectDataError &&
    (error.code.startsWith('WeeklyReportForm') ||
      error.code.startsWith('WeeklyReportTemplate') ||
      error.code === 'InvalidWeeklyReportForm')
  ) {
    const status = toWeeklyReportFormStatus(error.status)
    if (status >= 500) {
      // Request headers tie the failure to the request log; the body is not recorded.
      console.error('Weekly report form request failed.', {
        status,
        code: error.code,
        requestId: c.req.header('X-Request-Id'),
        correlationId: c.req.header('X-Correlation-Id')?.trim(),
        error,
      })
    }
    return c.json({ code: error.code, message: error.message }, status)
  }
  return toProjectDataErrorResponse(c, error)
}

/**
 * Narrows a weekly report form error status to the statuses the endpoints answer with.
 *
 * @param status - Status carried by the error.
 * @returns The same status when it is expected, otherwise 502.
 */
function toWeeklyReportFormStatus(status: number): 400 | 403 | 404 | 409 | 413 | 502 | 503 {
  switch (status) {
    case 400:
    case 403:
    case 404:
    case 409:
    case 413:
    case 503:
      return status
    default:
      return 502
  }
}
