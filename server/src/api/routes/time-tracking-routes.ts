import type { Hono } from 'hono'
import type { Context } from 'hono'
import { DEFAULT_WORKSPACE_CURRENCY } from '@mukuroji/contracts'
import { CognitoServiceError } from '../../modules/authentication'
import { ProjectDataError } from '../../modules/directory'
import { isTeamIssueNotFoundError } from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import {
  createTimeTrackingRouter,
} from '../../modules/time-tracking/adapter-in/http/time-tracking-router'
import { TimeTrackingError } from '../../modules/time-tracking'
import type { OwnWorkItemAction } from '../../modules/time-tracking/application/use-cases/derive-time-entry-candidates'
import type { AuditEventPage, AuditEventQuery, AuditEventV1 } from '../../modules/audit'
import { requireAppDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { toCognitoDirectoryErrorResponse } from '../shared/enterprise-access'
import { createPlanningCallerAuthorizationConditionChecks } from '../shared/planning-access'
import { canManageWorkspaceTimePeriods } from '../shared/time-period-access'
import { readBearerAccessToken, readJson } from '../shared/http'
import {
  listPermittedTeams,
  requireTeamPermission,
  requireWorkspaceBusinessWrite,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { loadAuthorizedTeamIssue } from '../shared/work-item-access'
import {
  projectAccessAllows,
  toWorkspaceAccessErrorResponse,
  type TeamPermissionContext,
} from '../shared/workspace-access'

const timeTrackingDependencies = {
  get timeTrackingService() {
    return requireAppDependencies().timeTracking.timeTrackingService
  },
}

/** Converts time tracking domain failures to safe API responses. */
function toTimeTrackingErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) return toCognitoDirectoryErrorResponse(c, error)
  if (error instanceof WorkspaceAccessError) return toWorkspaceAccessErrorResponse(c, error)
  if (error instanceof ProjectDataError || isTeamIssueNotFoundError(error)) {
    return toProjectDataErrorResponse(c, error)
  }
  if (!(error instanceof TimeTrackingError)) {
    console.error(error)
    return c.json({ code: 'TimeTrackingUnavailable', message: 'Time tracking is unavailable.' }, 502)
  }
  if (error.status >= 500) console.error(error)
  const status = error.status === 400 ||
    error.status === 401 ||
    error.status === 403 ||
    error.status === 404 ||
    error.status === 409 ||
    error.status === 413 ||
    error.status === 422 ||
    error.status === 503
    ? error.status
    : 502
  return c.json({ code: error.code, message: error.message }, status)
}

/**
 * Reads the Team permission context at the manager level.
 *
 * A direct Team grant lists every Team Project as managed; otherwise only the
 * Projects with a manager role are listed in `projectAccesses`.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team to check.
 * @returns The manager-level context, or `undefined` when the principal manages no Project of the Team.
 */
async function readTeamManagerContext(
  principal: WorkspacePrincipal,
  teamId: string,
): Promise<TeamPermissionContext | undefined> {
  try {
    return await requireTeamPermission(principal, teamId, 'manager')
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 403) return undefined
    throw error
  }
}

/** Fields of an audit event that tell an action on a Work Item. */
type OwnActionAuditEvent = Pick<AuditEventV1, 'entityType' | 'entityId' | 'eventType' | 'changes' | 'occurredAt'>

/** One page of the member's audit timeline, as far as the own-action read uses it. */
type OwnActionAuditPage = Pick<AuditEventPage, 'nextCursor'> & {
  /** Events of the page. */
  events: OwnActionAuditEvent[]
}

/** Audit events that mark the member working on a Work Item. */
const OWN_WORK_ITEM_ACTION_EVENT_TYPES = ['work-item.updated', 'comment.created', 'comment.replied'] as const

/** Work Item fields whose change in a `work-item.updated` event is a status change. */
const STATUS_FIELDS: ReadonlySet<string> = new Set(['workflowStatusId', 'statusCategory'])

/** Most audit pages read for one candidate request, each of the largest audit page size. */
const OWN_WORK_ITEM_ACTION_PAGE_LIMIT = 10

/** Audit page size used for the member's own actions. */
const OWN_WORK_ITEM_ACTION_PAGE_SIZE = 100

/**
 * Reads the member's own status changes and comments on Work Items from their audit timeline.
 *
 * Only events whose entity is a Team Work Item count; an update counts only when it changed the
 * status. The read stops after a fixed number of pages and then reports itself incomplete.
 *
 * @param queryAuditEvents - Reads one page of the audit timeline.
 * @param scope - Workspace, the member's audit actor ID, and the period (inclusive ISO 8601 start, exclusive end).
 * @returns The actions and whether every page was read.
 */
export async function listOwnWorkItemActions(
  queryAuditEvents: (query: AuditEventQuery) => Promise<OwnActionAuditPage>,
  scope: { workspaceId: string; actorId: string; from: string; to: string },
): Promise<{ actions: OwnWorkItemAction[]; complete: boolean }> {
  const actions: OwnWorkItemAction[] = []
  let cursor: string | undefined
  for (let page = 0; page < OWN_WORK_ITEM_ACTION_PAGE_LIMIT; page += 1) {
    const result = await queryAuditEvents({
      ...scope,
      eventTypes: OWN_WORK_ITEM_ACTION_EVENT_TYPES,
      limit: OWN_WORK_ITEM_ACTION_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    })
    for (const event of result.events) {
      const action = toOwnWorkItemAction(event)
      if (action) actions.push(action)
    }
    if (!result.nextCursor) return { actions, complete: true }
    cursor = result.nextCursor
  }
  return { actions, complete: false }
}

/**
 * Reads one audit event as an action on a Team Work Item.
 *
 * @param event - Audit event of the member.
 * @returns The action, or undefined for an event on something else or an update that kept the status.
 */
function toOwnWorkItemAction(event: OwnActionAuditEvent): OwnWorkItemAction | undefined {
  if (event.entityType !== 'work-item') return undefined
  const match = /^team\/([^/]+)\/issue\/([^/]+)$/u.exec(event.entityId)
  const teamId = match?.[1]
  const workItemId = match?.[2]
  if (!teamId || !workItemId) return undefined
  if (event.eventType === 'work-item.updated') {
    if (!event.changes.some((change) => STATUS_FIELDS.has(change.field))) return undefined
    return { teamId, workItemId, occurredAt: event.occurredAt, source: 'status' }
  }
  return { teamId, workItemId, occurredAt: event.occurredAt, source: 'comment' }
}

/**
 * Registers the time tracking HTTP routes on the shared route application.
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerTimeTrackingRoutes(routeApp: Hono): void {
  routeApp.route('/', createTimeTrackingRouter({
    readBearerAccessToken,
    authenticate: async (accessToken, context) =>
      await authenticateWorkspacePrincipal(accessToken, undefined, context),
    requireWrite: (principal) => {
      requireWorkspaceBusinessWrite(principal)
    },
    requireTeamPermission: async (principal, teamId, minimum) => {
      await requireTeamPermission(principal, teamId, minimum)
    },
    listTimeTrackingTeams: async (principal, minimum) =>
      (await listPermittedTeams(principal, minimum)).map((context) => ({
        teamId: context.team.id,
        name: context.team.name,
      })),
    canManageRates: async (principal, teamId) => await readTeamManagerContext(principal, teamId) !== undefined,
    canManageWholeTeam: async (principal, teamId) =>
      principal.isSystemAdmin || (await readTeamManagerContext(principal, teamId))?.directTeamGrant === true,
    canManageWorkspacePeriods: async (principal) => canManageWorkspaceTimePeriods(principal),
    listWorkspaceTeams: async (principal) =>
      (await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'en', true)).teams
        .map((team) => ({ teamId: team.id, name: team.name })),
    getAccessibleProjectIds: async (principal, teamId) => {
      const context = await requireTeamPermission(principal, teamId, 'viewer')
      if (principal.isSystemAdmin) return undefined
      return new Set(
        (context.projectAccesses ?? [])
          .filter((access) => projectAccessAllows(access, 'viewer'))
          .map((access) => access.projectId),
      )
    },
    getManagedProjectIds: async (principal, teamId) => {
      if (principal.isSystemAdmin) return undefined
      const context = await readTeamManagerContext(principal, teamId)
      return new Set(
        (context?.projectAccesses ?? [])
          .filter((access) => projectAccessAllows(access, 'manager'))
          .map((access) => access.projectId),
      )
    },
    readDefaultCurrency: async (principal) =>
      (await workspaceDependencies.tenantAdministration.getProfile(principal.directoryId))?.defaultCurrency ??
        DEFAULT_WORKSPACE_CURRENCY,
    verifyProject: async (principal, teamId, projectId, minimum) => {
      const context = await requireTeamPermission(principal, teamId, minimum)
      if (
        !principal.isSystemAdmin &&
        !(context.projectAccesses ?? []).some((access) =>
          access.projectId === projectId && projectAccessAllows(access, minimum)
        )
      ) {
        throw new ProjectDataError(
          403,
          'ProjectAccessDenied',
          `User "${principal.userKey}" cannot access project "${projectId}".`,
        )
      }
    },
    verifyWorkItem: async (principal, teamId, workItemId, minimum = 'member') => {
      const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, minimum)
      return detail.issue.assignedProjectId ?? undefined
    },
    // Fences the owner's membership version and Enterprise control revision, so a member removed
    // after the check cannot delete.
    createAuthorizationConditionChecks: (principal) =>
      createPlanningCallerAuthorizationConditionChecks(principal, [], principal.principalKind !== 'service-account'),
    isWorkItemUnavailable: (error) =>
      isTeamIssueNotFoundError(error) ||
      ((error instanceof ProjectDataError || error instanceof WorkspaceAccessError || error instanceof TimeTrackingError) &&
        (error.status === 403 || error.status === 404)),
    listOwnWorkItemActions: async (principal, from, to) => await listOwnWorkItemActions(
      async (query) => await workspaceDependencies.auditEvents.query(query),
      { workspaceId: principal.directoryId, actorId: principal.actorId, from, to },
    ),
    getTimeTracking: () => timeTrackingDependencies.timeTrackingService,
    readJson,
    mapError: toTimeTrackingErrorResponse,
  }))
}
