import type { Context, Hono } from 'hono'
import {
  extractWorkspaceAskTerms,
  parsePrecedentSearchRequest,
  PRECEDENT_SEARCH_SCHEMA_VERSION,
  PROJECT_PRECEDENT_MAX_LINK_READS,
  PROJECT_PRECEDENT_MAX_UPDATES,
  PROJECT_PRECEDENT_SCHEMA_VERSION,
  parseCreateProjectFromPrecedentRequest,
  type CreateProjectFromPrecedentRequest,
  type CreateProjectFromPrecedentResponse,
  type PrecedentSearchResponse,
  type ProjectPrecedentResponse,
  type ProjectRetrospective,
} from '@mukuroji/contracts'
import { CognitoServiceError } from '../../modules/authentication'
import { AutomationError } from '../../modules/automation'
import { ProjectDataError, type ProjectAccessEntry, type ProjectDirectoryTeamResponse } from '../../modules/directory'
import {
  buildProjectProcedure,
  copyProjectPrecedent,
  PrecedentCopyError,
  rankPrecedents,
  type PrecedentCandidate,
  type PrecedentWorkItemSource,
  type ProcedureLinkSource,
  type ProcedureMemberSource,
  type ProcedureUpdateSource,
  type ProcedureWorkItemSource,
} from '../../modules/precedent-search'
import { currentWorkItemWebLinks, type TeamIssueResponseItem } from '../../modules/work-items'
import {
  createProjectTemplateWorkItems,
  expandProjectTemplateWorkItems,
  findProjectTemplateProject,
  preflightProjectTemplateWorkItems,
  type ExpandedProjectTemplateWorkItem,
} from '../shared/automation-project-template'
import { readWorkspaceWorkItemCalendarPolicy } from '../shared/workspace-calendar'
import { toWorkItemConfigurationErrorResponse } from '../shared/collaboration-access'
import { mapInOrderWithConcurrency } from '../shared/agent-run-access'
import { mapAutomationErrorStatus } from '../shared/automation-access'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { readBearerAccessToken, readJson, toAuthErrorResponse } from '../shared/http'
import {
  canAccessAssignedProject,
  createApiMutationContext,
  hasEnterprisePermissionAtResource,
  readLegacyProjectScopeAccesses,
  requireTeamPermission,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessRead,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { createProjectReadCheck, readSummaryWorkItems } from '../shared/team-project-read'
import { readTeamWorkItemHierarchy } from '../shared/work-item-hierarchy'
import { listPlanningUpdatesAsPrincipal } from './planning-routes'
import {
  projectProjectSearchDocumentBestEffort,
  requireProjectCharterRead,
  saveProjectCharterFromPrecedent,
} from './project-charter-routes'

/** Teams read at the same time. */
const TEAM_READ_CONCURRENCY = 4

/** Project permissions checked at the same time within one Team. */
const PERMISSION_CHECK_CONCURRENCY = 8

/** Work Item links read at the same time for one procedure. */
const LINK_READ_CONCURRENCY = 8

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

  /** Rebuilds a past Project's procedure from its records, limited to what the caller can read (#865). */
  routeApp.get('/api/teams/:teamId/projects/:projectId/precedent', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const teamId = c.req.param('teamId').trim()
      const projectId = c.req.param('projectId').trim()
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      return c.json(await readProjectPrecedent(principal, teamId, projectId))
    } catch (error) {
      return toPrecedentErrorResponse(c, error)
    }
  })

  /**
   * Creates a proposed Project with the chosen steps of a past Project: each step and its Work
   * Items take as many working days as they took then, and the new charter names the precedent.
   * The past Project is not changed. A retry with the same Idempotency-Key resumes the same copy.
   */
  routeApp.post('/api/teams/:teamId/projects/:projectId/precedent/copies', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const teamId = c.req.param('teamId').trim()
      const projectId = c.req.param('projectId').trim()
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      // Creating a Project is a Workspace administration task, as on the Project directory.
      requireWorkspaceAdministration(principal)
      // The route rule authorizes `projects.write` at the past Project; the new one is created in
      // its Team, which an Enterprise role may grant separately.
      if (!hasEnterpriseTeamProjectWrite(principal, teamId)) {
        return c.json({ code: 'WorkspacePermissionDenied', message: 'You cannot create Projects in this Team.' }, 403)
      }
      const idempotencyKey = c.req.header('Idempotency-Key')?.trim()
      if (!idempotencyKey) {
        return c.json({ code: 'IdempotencyKeyRequired', message: 'Idempotency-Key is required.' }, 400)
      }
      let request: CreateProjectFromPrecedentRequest
      try {
        request = parseCreateProjectFromPrecedentRequest(await readJson<unknown>(c.req))
      } catch (error) {
        if (error instanceof TypeError) return c.json({ code: 'InvalidPrecedentCopy', message: error.message }, 400)
        throw error
      }
      return c.json(await copyProjectPrecedentAsCaller(c, principal, teamId, projectId, request, idempotencyKey), 201)
    } catch (error) {
      if (error instanceof PrecedentCopyError) {
        return c.json({ code: error.code, message: error.message }, error.code === 'InvalidPrecedentCopy' ? 400 : 409)
      }
      if (error instanceof CognitoServiceError) return toAuthErrorResponse(c, error)
      // The shared Work Item writer reports a change midway, such as the caller's role, this way;
      // a retry with the same Idempotency-Key resumes the copy.
      if (error instanceof AutomationError) {
        const status = mapAutomationErrorStatus(error.category)
        if (status >= 500) console.error(error)
        return c.json({ code: error.code, message: error.message }, status)
      }
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })
}

/**
 * Runs the precedent copy use case with adapters that act as the caller.
 *
 * @param c - Hono request context used for audit metadata.
 * @param principal - Workspace administrator.
 * @param teamId - Team that owns both Projects.
 * @param projectId - The past Project.
 * @param request - Name, start date, chosen steps, and description.
 * @param idempotencyKey - Key of the request; the copy's IDs derive from it and the input.
 * @returns The new Project.
 */
async function copyProjectPrecedentAsCaller(
  c: Context,
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
  request: CreateProjectFromPrecedentRequest,
  idempotencyKey: string,
): Promise<CreateProjectFromPrecedentResponse> {
  const workspaceId = principal.directoryId
  // Creating the Project advances the caller's Workspace member version, so later writes act as
  // the member is after that write.
  let writer = principal
  const { project, workItemCount } = await copyProjectPrecedent<ExpandedProjectTemplateWorkItem>({
    readProcedure: () => readProjectPrecedent(principal, teamId, projectId),
    readCalendarPolicy: () => readWorkspaceWorkItemCalendarPolicy(workspaceId, { teamId }),
    planWorkItems: (template, startDate, calendarPolicy) => {
      const workItems = expandProjectTemplateWorkItems(template, startDate, calendarPolicy)
      const endDate = workItems.map((workItem) => workItem.schedule.endDate).sort().at(-1)
      return { workItems, ...(endDate ? { endDate } : {}) }
    },
    preflightWorkItems: (workItems) => preflightProjectTemplateWorkItems(principal, teamId, workItems),
    listProjectsWithIdPrefix: async (prefix) => {
      // Project IDs are reserved across Teams, so every Team is searched; read consistently.
      const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(workspaceId, 'ja', true)
      return directory.teams.flatMap((team) => team.projects)
        .filter((candidate) => candidate.id.startsWith(prefix))
        .map((candidate) => ({ id: candidate.id, name: candidate.name }))
    },
    createProposedProject: async (copyId, name) => {
      const existing = await findProjectTemplateProject(workspaceId, teamId, copyId)
      if (existing) return { id: existing.id, name: existing.name }
      const { project: created } = await workspaceDependencies.projectDirectory.createProject(
        workspaceId,
        teamId,
        { name, lifecycleState: 'proposed', idempotencyResourceId: copyId },
        { userKey: principal.userKey, workspaceMemberVersion: principal.workspaceMember.version },
        createApiMutationContext(c, principal, { teamId, precedentProjectId: projectId, ...request }, copyId),
      )
      writer = await readCopyWriterAfterProjectCreation(principal)
      return { id: created.id, name: created.name }
    },
    readCharter: async (newProjectId) => {
      const state = await workspaceDependencies.projectDirectory.getProjectCharter(workspaceId, teamId, newProjectId)
      return {
        revision: state.revision,
        ...(state.charter.precedentProjectId ? { precedentProjectId: state.charter.precedentProjectId } : {}),
      }
    },
    saveCharter: async (newProjectId, expectedRevision, charter) => {
      await saveProjectCharterFromPrecedent(c, writer, teamId, newProjectId, {
        expectedRevision,
        charter: { ...charter, repositoryUrls: [] },
      }, projectId)
    },
    // The Project ID is the copy's ID, so the Work Item IDs derive from the key and the input too.
    createWorkItems: async (newProjectId, workItems) =>
      (await createProjectTemplateWorkItems(c, writer, { id: newProjectId }, teamId, newProjectId, workItems)).length,
    afterCopy: (newProjectId) => projectProjectSearchDocumentBestEffort(workspaceId, teamId, newProjectId, 'precedent copy'),
  }, { workspaceId, teamId, projectId, callerKey: principal.userKey, idempotencyKey, request })
  return {
    teamId,
    projectId: project.id,
    name: project.name,
    href: `/projects/${encodeURIComponent(project.id)}/overview?${new URLSearchParams({ teamId }).toString()}`,
    workItemCount,
  }
}

/**
 * Reads one Project's records the caller can see and rebuilds its procedure.
 *
 * A Team the caller cannot read answers 403; a Project outside the Team and a Project the caller
 * may not see both answer 404, so the response does not reveal which Projects exist.
 *
 * @param principal - Caller.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns The procedure.
 */
async function readProjectPrecedent(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
): Promise<ProjectPrecedentResponse> {
  const context = await requireTeamPermission(principal, teamId, 'viewer')
  const project = context.team.projects.find((candidate) => candidate.id === projectId)
  if (
    !project ||
    !canAccessAssignedProject(principal, context, projectId, 'viewer') ||
    !hasEnterpriseProjectRead(principal, teamId, projectId)
  ) {
    throw new ProjectDataError(404, 'ProjectNotFound', `Project "${projectId}" was not found.`)
  }
  const workspaceId = principal.directoryId
  const scope = { workspaceId, teamId, projectId }
  const canRead = createProjectReadCheck(principal, context)
  const [charter, retrospective, decisions, stumbles, updates, workItemRead, members] = await Promise.all([
    workspaceDependencies.projectDirectory.getProjectCharter(workspaceId, teamId, projectId),
    workItemDependencies.projectRetrospectives.get(scope),
    workItemDependencies.projectDecisionLogs.list(scope),
    workItemDependencies.projectRaidLogs.list(scope),
    readProjectUpdates(principal, teamId, projectId),
    readProjectWorkItems(principal, context, projectId, (issue) => issue.assignedProjectId === projectId && canRead(projectId)),
    readMembers(workspaceId),
  ])
  const links = await readLinks(workspaceId, teamId, workItemRead.issues)
  const procedure = buildProjectProcedure({
    teamId,
    projectId,
    workItems: workItemRead.workItems,
    decisions: decisions.filter((decision) => decision.status !== 'withdrawn').map((decision) => ({
      id: decision.id,
      title: decision.title,
      ...(decision.rationale ? { rationale: decision.rationale } : {}),
      decidedAt: decision.decidedAt,
      relatedWorkItemIds: decision.relatedWorkItemIds ?? [],
      deciderKeys: decision.deciderMemberIds ?? [],
    })),
    stumbles: stumbles.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      ...(entry.response ? { response: entry.response } : {}),
      createdAt: entry.createdAt,
      relatedWorkItemIds: entry.relatedWorkItemIds ?? [],
      ...(entry.ownerMemberId ? { ownerKey: entry.ownerMemberId } : {}),
    })),
    updates: updates.updates,
    links: links.byWorkItem,
    members,
  })
  const { purpose, tags } = charter.charter
  return {
    schemaVersion: PROJECT_PRECEDENT_SCHEMA_VERSION,
    teamId,
    projectId,
    name: project.name,
    tags: [...tags],
    ...(purpose ? { purpose } : {}),
    closed: project.lifecycleState === 'closed',
    retrospective: retrospective?.status === 'confirmed' ? 'confirmed' : 'unconfirmed',
    ...(retrospective?.summary ? { summary: retrospective.summary } : {}),
    lessons: (retrospective?.lessons ?? []).map((lesson) => ({ kind: lesson.kind, text: lesson.text })),
    ...procedure,
    ...(workItemRead.incomplete || links.incomplete || updates.incomplete ? { incomplete: true as const } : {}),
  }
}

/**
 * Reads the Project's Work Items in WBS order.
 *
 * When the Team is too large for its WBS to be read at once, the Work Items are read without it
 * and each becomes its own step; when even that is too large, the procedure has no steps. Both
 * mark the procedure incomplete.
 *
 * @param principal - Caller.
 * @param context - Caller's Team context at viewer level.
 * @param projectId - Project ID.
 * @param isReadable - Whether a Work Item belongs to the Project and the caller may read it.
 * @returns The Work Items as the procedure reads them, and the issues they came from.
 */
async function readProjectWorkItems(
  principal: WorkspacePrincipal,
  context: Awaited<ReturnType<typeof requireTeamPermission>>,
  projectId: string,
  isReadable: (issue: TeamIssueResponseItem) => boolean,
): Promise<{ workItems: ProcedureWorkItemSource[], issues: TeamIssueResponseItem[], incomplete: boolean }> {
  let issues: TeamIssueResponseItem[]
  try {
    issues = await readSummaryWorkItems(principal, context, (assigned) => assigned === projectId)
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 413) return { workItems: [], issues: [], incomplete: true }
    throw error
  }
  issues = issues.filter(isReadable)
  const byId = new Map(issues.map((issue) => [issue.id, issue]))
  let nodes: { workItemId: string, parentWorkItemId: string | null, wbsNumber: string }[]
  let incomplete = false
  try {
    nodes = (await readTeamWorkItemHierarchy(principal.directoryId, context.team.id, isReadable)).nodes
  } catch (error) {
    if (!(error instanceof ProjectDataError) || (error.status !== 413 && error.status !== 503)) throw error
    incomplete = true
    nodes = issues.map((issue) => ({ workItemId: issue.id, parentWorkItemId: null, wbsNumber: '' }))
  }
  const workItems = nodes.flatMap((node): ProcedureWorkItemSource[] => {
    const issue = byId.get(node.workItemId)
    if (!issue) return []
    return [{
      id: issue.id,
      title: issue.title,
      parentId: node.parentWorkItemId !== null && byId.has(node.parentWorkItemId) ? node.parentWorkItemId : null,
      wbsNumber: node.wbsNumber,
      statusCategory: issue.statusCategory,
      ...(issue.actualStartDate ? { actualStartDate: issue.actualStartDate } : {}),
      ...(issue.actualEndDate ? { actualEndDate: issue.actualEndDate } : {}),
      assigneeKey: issue.assigneeUserId,
      ...(issue.assigneeName ? { assigneeName: issue.assigneeName } : {}),
      contributorKeys: (issue.contributorAssignments ?? []).flatMap((assignment) =>
        assignment.memberUserId ? [assignment.memberUserId] : []),
      hasAcceptanceCriteria: (issue.acceptanceCriteria?.length ?? 0) > 0,
    }]
  })
  return { workItems, issues, incomplete }
}

/**
 * Reads the links left on the Project's Work Items, up to {@link PROJECT_PRECEDENT_MAX_LINK_READS}.
 *
 * @param workspaceId - Workspace ID.
 * @param teamId - Team ID.
 * @param issues - The Project's readable Work Items.
 * @returns Links by Work Item, and whether some Work Items were left unread.
 */
async function readLinks(workspaceId: string, teamId: string, issues: readonly TeamIssueResponseItem[]) {
  const read = issues.slice(0, PROJECT_PRECEDENT_MAX_LINK_READS)
  const entries = await mapInOrderWithConcurrency(read, LINK_READ_CONCURRENCY, async (issue) => {
    const state = await workItemDependencies.workItemWebLinks.get(workspaceId, teamId, issue.id)
    const links = currentWorkItemWebLinks(state, issue.createdAt).links.map((link): ProcedureLinkSource => ({
      url: link.url,
      ...(link.title ? { title: link.title } : {}),
    }))
    return [issue.id, links] as const
  })
  return { byWorkItem: new Map(entries), incomplete: issues.length > read.length }
}

/**
 * Reads the Project's latest status updates the caller can see.
 *
 * A Project the caller cannot read updates of, or one that has none, gives no updates. Only the
 * Project's own Team is read, so the size of other Teams does not fail the procedure.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @returns The updates, and whether older ones were left out.
 */
async function readProjectUpdates(principal: WorkspacePrincipal, teamId: string, projectId: string) {
  // The status-update API needs `planning.read`; the procedure route is authorized with
  // `projects.read`, so an Enterprise reader without it sees no updates.
  if (principal.enterprisePermissions !== undefined && !hasEnterprisePermissionAtResource(principal, 'planning.read', {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: projectId,
    parentTeamId: teamId,
  })) {
    return { updates: [], incomplete: false }
  }
  try {
    const { page } = await listPlanningUpdatesAsPrincipal(principal, {
      target: { type: 'project', teamId, projectId },
      limit: PROJECT_PRECEDENT_MAX_UPDATES,
    })
    const updates = page.updates.map((update): ProcedureUpdateSource => ({
      id: update.id,
      createdAt: update.createdAt,
      health: update.health,
      summary: update.summary,
    }))
    return { updates, incomplete: page.nextCursor !== undefined }
  } catch (error) {
    if (isHiddenOrMissing(error)) return { updates: [], incomplete: false }
    // The update read authorizes against the Project's Work Items; too many to read leaves the
    // updates out and marks the procedure incomplete instead of failing it.
    if (hasStatus(error, 413)) return { updates: [], incomplete: true }
    throw error
  }
}

/**
 * Reads the Workspace's members, deactivated ones included, so the procedure can tell who is still here.
 *
 * @param workspaceId - Workspace ID.
 * @returns Members by lower-cased member key.
 */
async function readMembers(workspaceId: string): Promise<Map<string, ProcedureMemberSource>> {
  const { workspaceAccess } = workspaceDependencies
  const members = workspaceAccess.listMembers
    ? await workspaceAccess.listMembers(workspaceId)
    : await workspaceAccess.listActiveMembers(workspaceId)
  const now = Date.now()
  return new Map(members.map((member) => {
    const expired = member.accessExpiresAt !== undefined && Date.parse(member.accessExpiresAt) <= now
    const name = member.name?.trim()
    return [member.memberKey.trim().toLowerCase(), {
      ...(name ? { name } : {}),
      active: member.status === 'active' && !expired,
    }] as const
  }))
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
 * Reads the caller as a Workspace member again after the copy created its Project, which advanced
 * the member's version that later writes are fenced on.
 *
 * @param principal - Caller as authenticated for the request.
 * @returns The caller with the member as it is now.
 * @throws PrecedentCopyError `PrecedentCopyAuthorizationChanged` when the caller is no longer an active member
 *   with the same role; a retry authorizes it again and resumes the copy.
 */
async function readCopyWriterAfterProjectCreation(principal: WorkspacePrincipal): Promise<WorkspacePrincipal> {
  const member = await workspaceDependencies.workspaceAccess.getActiveMember(principal.directoryId, principal.userKey)
  if (!member || member.role !== principal.workspaceMember.role) {
    throw new PrecedentCopyError('PrecedentCopyAuthorizationChanged', 'Your Workspace role changed. Reload and try again.')
  }
  return { ...principal, workspaceMember: member }
}

/**
 * Re-evaluates `projects.write` at a Team for Enterprise principals, where a copy creates its Project.
 *
 * @param principal - Caller.
 * @param teamId - Team the new Project joins.
 * @returns Whether the caller may create Projects there; always true without Enterprise roles.
 */
function hasEnterpriseTeamProjectWrite(principal: WorkspacePrincipal, teamId: string): boolean {
  return principal.enterprisePermissions === undefined || hasEnterprisePermissionAtResource(principal, 'projects.write', {
    workspaceId: principal.directoryId,
    kind: 'team',
    targetId: teamId,
  })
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
  return hasStatus(error, 403) || hasStatus(error, 404)
}

/**
 * Reports whether an error carries an HTTP status.
 *
 * @param error - Error from a read.
 * @param status - HTTP status to look for.
 * @returns Whether the error has that status.
 */
function hasStatus(error: unknown, status: number): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === status
}
