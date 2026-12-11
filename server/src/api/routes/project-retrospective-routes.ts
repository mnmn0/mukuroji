import { createHash } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { ProjectRetrospectiveResponse } from '@mukuroji/contracts'
import { CognitoServiceError } from '../../modules/authentication'
import { createProjectCharterPerson, type ProjectAccessEntry, ProjectDataError } from '../../modules/directory'
import type { EnterpriseAuthorizationResource } from '../../modules/enterprise-identity'
import {
  readProjectRetrospectiveUseCase,
  saveProjectRetrospectiveUseCase,
  type ProjectRetrospectiveReferences,
  type ProjectRetrospectiveScope,
} from '../../modules/project-retrospective'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { toCognitoDirectoryErrorResponse } from '../shared/enterprise-access'
import { readBearerAccessToken, readJson, toAuthErrorResponse } from '../shared/http'
import { createPlanningCallerAuthorizationConditionChecks } from '../shared/planning-access'
import {
  createApiMutationContext,
  getEffectiveProjectScopeAccessList,
  hasEnterprisePermissionAtResource,
  requireWorkspaceBusinessRead,
  requireWorkspaceBusinessWrite,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { loadAuthorizedTeamIssue } from '../shared/work-item-access'
import type { TeamPermissionReadContext } from '../shared/workspace-access'
import {
  describeProjectCharterViewer,
  requireProjectCharterManagement,
  requireProjectCharterRead,
} from './project-charter-routes'

/**
 * Registers the Project retrospective endpoints (ADR 0130).
 *
 * Reading needs the same access as reading the charter. Saving and confirming needs the access
 * that closes the Project: a Workspace administrator or a manager of the Project.
 *
 * @param routeApp - Hono app the routes are added to.
 */
export function registerProjectRetrospectiveRoutes(routeApp: Hono): void {
  /** Returns the Project's retrospective, or `null` before anyone saved one. */
  routeApp.get('/api/teams/:teamId/projects/:projectId/retrospective', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const { teamId, projectId } = readRoute(c)
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      await requireProjectCharterRead(principal, teamId, projectId)
      // A Workspace administrator passes the read check without a directory lookup, so a Project
      // of another Team would otherwise read as one with no retrospective yet.
      await requireProjectInTeam(principal.directoryId, teamId, projectId)
      const { canEdit } = await describeProjectCharterViewer(principal, teamId, projectId)
      return c.json(await readProjectRetrospectiveUseCase(
        workItemDependencies.projectRetrospectives,
        { workspaceId: principal.directoryId, teamId, projectId },
        { canEdit },
      ))
    } catch (error) {
      return toRetrospectiveErrorResponse(c, error)
    }
  })

  /** Replaces the Project's retrospective, confirming it or returning it to a draft. */
  routeApp.put('/api/teams/:teamId/projects/:projectId/retrospective', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const { teamId, projectId } = readRoute(c)
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      await requireProjectCharterManagement(principal, teamId, projectId)
      const body = await readJson<unknown>(c.req)
      const scope = { workspaceId: principal.directoryId, teamId, projectId }
      const auditContext = createApiMutationContext(c, principal, body)
      // The response's capabilities are read before the save, so a failed read after the commit
      // never reports a stored retrospective as a failed save.
      const { canEdit } = await describeProjectCharterViewer(principal, teamId, projectId)
      const retrospective = await saveProjectRetrospectiveUseCase(
        workItemDependencies.projectRetrospectives,
        scope,
        body,
        {
          now: new Date().toISOString(),
          callerAuthorization: await createCallerAuthorization(principal, teamId, projectId),
          auditContext,
          saveKey: createSaveReceipt([teamId, projectId, auditContext.actor.id, auditContext.idempotencyKeyHash]),
          saveReceipt: createSaveReceipt([
            teamId,
            projectId,
            auditContext.actor.id,
            auditContext.idempotencyKeyHash,
            auditContext.requestFingerprint,
          ]),
          confirmer: createProjectCharterPerson(
            principal.userKey,
            principal.workspaceMember.name,
            principal.workspaceMember.email,
          ),
          resolveReferences: (request) => resolveReferences(principal, scope, request),
        },
      )
      return c.json({ teamId, projectId, retrospective, viewer: { canEdit } } satisfies ProjectRetrospectiveResponse)
    } catch (error) {
      return toRetrospectiveErrorResponse(c, error)
    }
  })
}

/**
 * Hashes the parts that identify one save request. Without the request fingerprint it is the key
 * that tells a retry apart from the same Idempotency-Key sent with other content; with it, the
 * receipt that proves the request was applied.
 *
 * @param parts - Team, Project, actor, Idempotency-Key hash, and optionally the request fingerprint.
 * @returns A hexadecimal hash.
 */
function createSaveReceipt(parts: readonly string[]) {
  return createHash('sha256').update(JSON.stringify(['project-retrospective-save', ...parts])).digest('hex')
}

/**
 * Requires the Project to be an active Project of the Team.
 *
 * @param workspaceId - Workspace that owns the Team.
 * @param teamId - Team in the path.
 * @param projectId - Project in the path.
 * @throws ProjectDataError 404 when the Team has no such Project.
 */
async function requireProjectInTeam(workspaceId: string, teamId: string, projectId: string) {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(workspaceId, 'ja')
  const inTeam = directory.teams.find((team) => team.id === teamId)?.projects.some((project) => project.id === projectId)
  if (!inTeam) throw new ProjectDataError(404, 'ProjectNotFound', `Project "${projectId}" was not found.`)
}

/**
 * Reads and trims the Team and Project identifiers of a retrospective route.
 *
 * @param c - Hono request context.
 * @returns The route identifiers.
 * @throws ProjectDataError when either identifier is missing.
 */
function readRoute(c: Context) {
  const teamId = c.req.param('teamId')?.trim()
  const projectId = c.req.param('projectId')?.trim()
  if (!teamId || !projectId) {
    throw new ProjectDataError(400, 'InvalidProjectRetrospective', 'Team ID and Project ID are required.')
  }
  return { teamId, projectId }
}

/**
 * Builds the commit-time fences that fail a save when the caller lost access or the Team or
 * Project was archived after the request was authorized.
 *
 * @param principal - Authenticated principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose retrospective is saved.
 * @returns The condition checks.
 * @throws ProjectDataError 503 when the directory cannot build the active-reference fences.
 */
async function createCallerAuthorization(principal: WorkspacePrincipal, teamId: string, projectId: string) {
  const { projectDirectory } = workspaceDependencies
  if (!projectDirectory.createActiveReferenceConditionChecks) {
    throw new ProjectDataError(503, 'ProjectRetrospectiveAuthorizationUnavailable', 'Project access cannot be verified.')
  }
  return [
    ...createPlanningCallerAuthorizationConditionChecks(principal, [], principal.principalKind !== 'service-account'),
    ...await projectDirectory.createActiveReferenceConditionChecks(principal.directoryId, teamId, projectId),
  ]
}

/**
 * Checks the records a retrospective names and reads their titles with the caller's access.
 *
 * Cited decisions and risk log entries must be in this Project's logs. Cited and unfinished Work
 * Items must be readable by the caller and assigned to this Project. A Project an unfinished Work
 * Item moves to must be another Project of the same Team that the caller can see. Every refusal
 * answers the same 400, so the response does not reveal which records exist. Titles are kept as
 * snapshots, so no fence pins the records at commit time (ADR 0130).
 *
 * @param principal - Authenticated principal saving the retrospective.
 * @param scope - Workspace, Team, and Project.
 * @param request - Records to check.
 * @returns The titles.
 * @throws ProjectDataError 400 for a record that is not allowed.
 */
async function resolveReferences(
  principal: WorkspacePrincipal,
  scope: ProjectRetrospectiveScope,
  request: Parameters<Parameters<typeof saveProjectRetrospectiveUseCase>[3]['resolveReferences']>[0],
): Promise<ProjectRetrospectiveReferences> {
  /**
   * Builds the error for a record or destination the caller may not name.
   *
   * @returns The 400 error that refuses the save.
   */
  const refused = () => new ProjectDataError(400, 'InvalidProjectRetrospective', 'A named record is not part of this Project.')
  const evidenceLabels = new Map<string, string>()
  const workItemTitles = new Map<string, string>()
  const kinds = new Set(request.evidence.map((ref) => ref.kind))
  const projectResource: EnterpriseAuthorizationResource = {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: scope.projectId,
    parentTeamId: scope.teamId,
  }
  // An Enterprise role can manage a Project without reading its logs, so the titles of logged
  // records are copied only for a caller who could read them from the logs themselves.
  if (
    (kinds.has('decision') || kinds.has('raid')) &&
    principal.enterprisePermissions !== undefined &&
    !hasEnterprisePermissionAtResource(principal, 'projects.read', projectResource)
  ) {
    throw refused()
  }
  if (kinds.has('decision')) {
    for (const entry of await workItemDependencies.projectDecisionLogs.list(scope)) {
      evidenceLabels.set(`decision:${entry.id}`, entry.title)
    }
  }
  if (kinds.has('raid')) {
    for (const entry of await workItemDependencies.projectRaidLogs.list(scope)) {
      evidenceLabels.set(`raid:${entry.id}`, entry.title)
    }
  }
  const workItemIds = [...new Set([
    ...request.evidence.filter((ref) => ref.kind === 'work-item').map((ref) => ref.id),
    ...request.workItemIds,
  ])]
  if (
    workItemIds.length > 0 &&
    principal.enterprisePermissions !== undefined &&
    !hasEnterprisePermissionAtResource(principal, 'work-items.read', projectResource)
  ) {
    throw refused()
  }
  // One directory read and one ACL read serve every Work Item; each item is still checked on its own.
  const readContext = workItemIds.length > 0 ? await createReadContext(principal, scope.workspaceId) : undefined
  const titles = await Promise.all(workItemIds.map(async (workItemId) => {
    try {
      const { detail } = await loadAuthorizedTeamIssue(
        principal,
        scope.teamId,
        workItemId,
        'viewer',
        { consistentIssueRead: true, includeEvents: false },
        readContext,
      )
      return detail.issue.assignedProjectId === scope.projectId ? detail.issue.title : undefined
    } catch (error) {
      if (isHiddenOrMissing(error)) return undefined
      throw error
    }
  }))
  workItemIds.forEach((workItemId, index) => {
    const title = titles[index]
    if (title === undefined) throw refused()
    workItemTitles.set(workItemId, title)
    evidenceLabels.set(`work-item:${workItemId}`, title)
  })
  // The destination must exist in the same Team whoever saves, because a Workspace administrator
  // passes the permission check below without a directory lookup.
  const teamProjects = request.destinationProjectIds.length > 0
    ? (await workspaceDependencies.projectDirectory.getProjectDirectory(scope.workspaceId, 'ja'))
        .teams.find((team) => team.id === scope.teamId)?.projects ?? []
    : []
  for (const destinationProjectId of request.destinationProjectIds) {
    if (!teamProjects.some((project) => project.id === destinationProjectId)) throw refused()
    // An Enterprise request lists Project roles only for the Project in the path, and its route
    // authorization covers only that Project, so the role at the destination is evaluated here.
    if (principal.enterprisePermissions !== undefined) {
      const canRead = hasEnterprisePermissionAtResource(principal, 'projects.read', {
        workspaceId: principal.directoryId,
        kind: 'project',
        targetId: destinationProjectId,
        parentTeamId: scope.teamId,
      })
      if (!canRead) throw refused()
      continue
    }
    try {
      // Same access as reading the destination's charter: a Workspace administrator or a viewer.
      await requireProjectCharterRead(principal, scope.teamId, destinationProjectId)
    } catch (error) {
      if (isHiddenOrMissing(error)) throw refused()
      throw error
    }
  }
  return { evidenceLabels, workItemTitles }
}

/**
 * Tells whether a read failed because the record is missing or hidden from the caller.
 *
 * @param error - Thrown error.
 * @returns Whether the error carries status 403 or 404.
 */
function isHiddenOrMissing(error: unknown) {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return error.status === 403 || error.status === 404
}

/**
 * Converts a retrospective failure to an HTTP response.
 *
 * @param c - Hono request context.
 * @param error - Thrown error.
 * @returns The response.
 */
function toRetrospectiveErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) {
    if (error.code === 'NotAuthorizedException' || error.code === 'CognitoAccessTokenInvalid') {
      return toAuthErrorResponse(c, error)
    }
    return toCognitoDirectoryErrorResponse(c, error)
  }
  if (
    error instanceof ProjectDataError &&
    (error.code.startsWith('ProjectRetrospective') || error.code === 'InvalidProjectRetrospective')
  ) {
    const status = error.status === 400 || error.status === 409 || error.status === 503 ? error.status : 502
    if (status >= 500) {
      console.error('Retrospective request failed.', { status, code: error.code, requestId: c.req.header('X-Request-Id'), error })
    }
    return c.json({ code: error.code, message: error.message }, status)
  }
  return toProjectDataErrorResponse(c, error)
}

/**
 * Reads the directory and the caller's Project ACL once for the Work Items one save names.
 *
 * @param principal - Caller saving the retrospective.
 * @param workspaceId - Workspace of the Project.
 * @returns Request-local context that resolves the ACL at most once.
 */
async function createReadContext(principal: WorkspacePrincipal, workspaceId: string): Promise<TeamPermissionReadContext> {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(workspaceId, 'ja')
  let projectAccesses: Promise<ProjectAccessEntry[]> | undefined
  return {
    directory,
    readProjectAccesses: () => projectAccesses ??= getEffectiveProjectScopeAccessList(principal, directory),
  }
}
