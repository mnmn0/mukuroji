import type { Context, Hono } from 'hono'
import {
  extractWorkspaceAskTerms,
  parsePrecedentSearchRequest,
  PRECEDENT_SEARCH_SCHEMA_VERSION,
  type PrecedentSearchResponse,
  type ProjectRetrospective,
} from '@mukuroji/contracts'
import { CognitoServiceError } from '../../modules/authentication'
import { ProjectDataError, type ProjectAccessEntry, type ProjectDirectoryTeamResponse } from '../../modules/directory'
import { rankPrecedents, type PrecedentCandidate, type PrecedentWorkItemSource } from '../../modules/precedent-search'
import { mapInOrderWithConcurrency } from '../shared/agent-run-access'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { readBearerAccessToken, readJson, toAuthErrorResponse } from '../shared/http'
import {
  hasEnterprisePermissionAtResource,
  readLegacyProjectScopeAccesses,
  requireTeamPermission,
  requireWorkspaceBusinessRead,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { createProjectReadCheck, readSummaryWorkItems } from '../shared/team-project-read'
import { requireProjectCharterRead } from './project-charter-routes'

/** Teams read at the same time. */
const TEAM_READ_CONCURRENCY = 4

/** Project permissions checked at the same time within one Team. */
const PERMISSION_CHECK_CONCURRENCY = 8

/** Closed Projects of one Team and what the caller may read of them. */
type TeamPrecedentRead = {
  /** Candidates of the Team. */
  candidates: PrecedentCandidate[]
  /** Whether the Team's Work Items were over the read limit and left out. */
  incomplete: boolean
}

/**
 * Registers the precedent search endpoint (ADR 0136).
 *
 * @param routeApp - Hono app the routes are added to.
 */
export function registerPrecedentRoutes(routeApp: Hono): void {
  /** Finds closed Projects close to a question, limited to what the caller can read. */
  routeApp.post('/api/precedents/search', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      let question: string
      try {
        question = parsePrecedentSearchRequest(await readJson<unknown>(c.req)).question
      } catch (error) {
        if (error instanceof TypeError) return c.json({ code: 'InvalidPrecedentSearch', message: error.message }, 400)
        throw error
      }
      return c.json(await searchPrecedents(principal, question))
    } catch (error) {
      return toPrecedentErrorResponse(c, error)
    }
  })
}

/**
 * Maps a failure of a precedent route to its response. An expired, revoked, or invalid token
 * answers 401 like the other authenticated routes, so the Web session guard can sign in again.
 *
 * @param c - Request context.
 * @param error - Failure.
 * @returns The error response.
 */
export function toPrecedentErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) return toAuthErrorResponse(c, error)
  return toProjectDataErrorResponse(c, error)
}

/**
 * Collects the closed Projects the caller can read and ranks them against the question.
 *
 * @param principal - Caller.
 * @param question - Question in the caller's words.
 * @returns The precedents.
 */
async function searchPrecedents(principal: WorkspacePrincipal, question: string): Promise<PrecedentSearchResponse> {
  // Precedent search has no Work Item key lookup, so words such as ISO-27001 stay search terms.
  const terms = extractWorkspaceAskTerms(question, { keepKeyShapedWords: true })
  if (terms.length === 0) return { schemaVersion: PRECEDENT_SEARCH_SCHEMA_VERSION, terms, precedents: [] }
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja')
  const teams = directory.teams.filter((team) => team.projects.some((project) => project.lifecycleState === 'closed'))
  // The caller's legacy Project ACLs are read once per search and shared by every candidate check.
  let legacyAccesses: Promise<ProjectAccessEntry[]> | undefined
  const readLegacyAccesses = () => (legacyAccesses ??= readLegacyProjectScopeAccesses(principal))
  const reads = await mapInOrderWithConcurrency(
    teams,
    TEAM_READ_CONCURRENCY,
    (team) => readTeamPrecedents(principal, team, readLegacyAccesses),
  )
  const precedents = rankPrecedents(reads.flatMap((read) => read.candidates), terms)
  return {
    schemaVersion: PRECEDENT_SEARCH_SCHEMA_VERSION,
    terms,
    precedents,
    ...(reads.some((read) => read.incomplete) ? { incomplete: true as const } : {}),
  }
}

/**
 * Reads the closed Projects of one Team that the caller can read, with their charters,
 * retrospectives, and Work Items.
 *
 * @param principal - Caller.
 * @param team - Team with at least one closed Project.
 * @param readLegacyAccesses - Returns the caller's legacy Project ACLs, read once per search.
 * @returns The Team's candidates.
 */
async function readTeamPrecedents(
  principal: WorkspacePrincipal,
  team: ProjectDirectoryTeamResponse,
  readLegacyAccesses: () => Promise<ProjectAccessEntry[]>,
): Promise<TeamPrecedentRead> {
  const closed = team.projects.filter((project) => project.lifecycleState === 'closed')
  const readable = (await mapInOrderWithConcurrency(closed, PERMISSION_CHECK_CONCURRENCY, async (project) => {
    try {
      if (!hasEnterpriseProjectRead(principal, team.id, project.id)) return undefined
      await requireProjectCharterRead(principal, team.id, project.id, readLegacyAccesses)
      return project
    } catch (error) {
      if (isHiddenOrMissing(error)) return undefined
      throw error
    }
  })).filter((project) => project !== undefined)
  if (readable.length === 0) return { candidates: [], incomplete: false }
  // One directory read for the Team's charters, rather than one per Project.
  const states = await workspaceDependencies.projectDirectory.listProjectCharters(
    principal.directoryId,
    team.id,
    readable.map((project) => project.id),
  )
  const charters = readable.flatMap((project) => {
    const state = states.get(project.id)
    // The directory listing may be stale; a Project reopened since then is not a precedent.
    return state?.lifecycleState === 'closed' ? [{ project, state }] : []
  })
  if (charters.length === 0) return { candidates: [], incomplete: false }

  const [retrospectives, workItemRead] = await Promise.all([
    workItemDependencies.projectRetrospectives.listTeam(principal.directoryId, team.id),
    readClosedProjectWorkItems(principal, team.id, new Set(charters.map(({ project }) => project.id))),
  ])
  const retrospectiveByProject = new Map<string, ProjectRetrospective>(
    retrospectives.map((retrospective) => [retrospective.projectId, retrospective]),
  )
  const candidates = charters.map(({ project, state }): PrecedentCandidate => {
    const retrospective = retrospectiveByProject.get(project.id)
    const workItems = workItemRead.byProject?.get(project.id)
    const { charter } = state
    return {
      teamId: team.id,
      projectId: project.id,
      name: project.name,
      tags: charter.tags,
      ...(charter.purpose ? { purpose: charter.purpose } : {}),
      ...(charter.description ? { description: charter.description } : {}),
      ...(charter.plannedStartDate ? { plannedStartDate: charter.plannedStartDate } : {}),
      ...(charter.plannedEndDate ? { plannedEndDate: charter.plannedEndDate } : {}),
      ...(retrospective ? { retrospective } : {}),
      ...(workItems ? { workItems } : {}),
    }
  })
  return { candidates, incomplete: workItemRead.byProject === undefined }
}

/**
 * Reads the Work Items of a Team's closed Projects that the caller may read.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param projectIds - Closed Projects whose charters the caller can read.
 * @returns Work Items by Project, with an entry (possibly empty) only for each Project whose Work
 *   Items the caller may read, so a Project without one shows no counts rather than zero; or no
 *   map when the Team was over the read limit.
 */
async function readClosedProjectWorkItems(
  principal: WorkspacePrincipal,
  teamId: string,
  projectIds: ReadonlySet<string>,
): Promise<{ byProject?: Map<string, PrecedentWorkItemSource[]> }> {
  let context
  try {
    context = await requireTeamPermission(principal, teamId, 'viewer')
  } catch (error) {
    // A Workspace administrator can read a charter without Team access; such a Project is compared without Work Items.
    if (isHiddenOrMissing(error)) return { byProject: new Map() }
    throw error
  }
  const canRead = createProjectReadCheck(principal, context)
  let workItems
  try {
    workItems = await readSummaryWorkItems(
      principal,
      context,
      (projectId) => projectId !== undefined && projectIds.has(projectId) && canRead(projectId),
    )
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 413) return {}
    throw error
  }
  const byProject = new Map<string, PrecedentWorkItemSource[]>(
    [...projectIds].filter((projectId) => canRead(projectId)).map((projectId) => [projectId, []]),
  )
  for (const workItem of workItems) {
    if (!workItem.assignedProjectId) continue
    const list = byProject.get(workItem.assignedProjectId)
    if (!list) continue
    list.push({
      id: workItem.id,
      title: workItem.title,
      statusCategory: workItem.statusCategory,
      ...(workItem.actualStartDate ? { actualStartDate: workItem.actualStartDate } : {}),
      ...(workItem.actualEndDate ? { actualEndDate: workItem.actualEndDate } : {}),
    })
  }
  return { byProject }
}

/**
 * Re-evaluates `projects.read` at one Project for Enterprise principals. The search route is
 * authorized at the Workspace with `workspace.read`, which would otherwise let the charter check
 * pass for every Project.
 *
 * @param principal - Caller.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns Whether the caller may read the Project; always true without Enterprise roles.
 */
function hasEnterpriseProjectRead(principal: WorkspacePrincipal, teamId: string, projectId: string): boolean {
  return principal.enterprisePermissions === undefined || hasEnterprisePermissionAtResource(principal, 'projects.read', {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: projectId,
    parentTeamId: teamId,
  })
}

/**
 * Reports whether an error only means the caller cannot read a Project or Team, which leaves it
 * out instead of failing the search.
 *
 * @param error - Error from an access check or read.
 * @returns Whether the target is hidden or gone.
 */
function isHiddenOrMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return error.status === 403 || error.status === 404
}
