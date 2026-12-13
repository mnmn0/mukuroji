import type { Context, Hono } from 'hono'
import {
  parsePrecedentSearchRequest,
  parseCreateProjectFromPrecedentRequest,
  PROJECT_PRECEDENT_MAX_WORK_ITEMS,
  type CreateProjectFromPrecedentRequest,
  type CreateProjectFromPrecedentResponse,
  WORK_ITEM_HIERARCHY_MAX_ITEMS,
  type WorkItemScheduleCalendarPolicy,
} from '@mukuroji/contracts'
import { CognitoServiceError } from '../../modules/authentication'
import { AutomationError } from '../../modules/automation'
import { ProjectDataError } from '../../modules/directory'
import {
  copyProjectPrecedent,
  mergePrecedentCopyCharter,
  PRECEDENT_COPY_MAX_WORK_ITEMS,
  PrecedentCopyError,
  readProjectPrecedent,
  searchPrecedents,
} from '../../modules/precedent-search'
import {
  createProjectTemplateWorkItems,
  expandProjectTemplateWorkItems,
  findProjectTemplateProject,
  preflightProjectTemplateWorkItems,
  type ExpandedProjectTemplateWorkItem,
} from '../shared/automation-project-template'
import { readWorkspaceWorkItemCalendarPolicy } from '../shared/workspace-calendar'
import { toWorkItemConfigurationErrorResponse } from '../shared/collaboration-access'
import { mapAutomationErrorStatus } from '../shared/automation-access'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { readBearerAccessToken, readJson, toAuthErrorResponse } from '../shared/http'
import {
  createApiMutationContext,
  createEnterpriseAuthorizationConditionChecks,
  hasEnterprisePermissionAtResource,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessRead,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { createPrecedentSearchReader } from './precedent-search-reader'
import { projectProjectSearchDocumentBestEffort, saveProjectCharterFromPrecedent } from './project-charter-routes'
import { createProjectPrecedentReader } from './project-precedent-reader'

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
      return c.json(await searchPrecedents(createPrecedentSearchReader(principal), question))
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
      return c.json(await readProjectPrecedent(createProjectPrecedentReader(principal, teamId, projectId), { teamId, projectId }))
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
  // Whether the copy's Project existed before this request, so an earlier attempt may have
  // created some of its Work Items.
  let resumedCopy = false
  // The procedure and the past calendars come from one read of the past Work Items.
  // A copy adds at most its own Work Items to the Team, so the past Project's WBS stays readable
  // for a resume even when the copy took the Team past the usual hierarchy limit.
  const reader = createProjectPrecedentReader(principal, teamId, projectId, {
    hierarchyAllowance: PRECEDENT_COPY_MAX_WORK_ITEMS,
  })
  let pastWorkItems: ReturnType<typeof reader.readWorkItems> | undefined
  const sharedReader: typeof reader = {
    ...reader,
    readWorkItems: () => (pastWorkItems ??= reader.readWorkItems()),
  }
  const { project, workItemCount } = await copyProjectPrecedent<ExpandedProjectTemplateWorkItem>({
    // The reader authorizes the past Project; its lifecycle is then read consistently from the
    // charter, so a Project reopened just now is refused. The procedure reads it again.
    readPrecedentProject: async () => {
      await sharedReader.requireProject()
      return { closed: (await sharedReader.readCharter()).lifecycleState === 'closed' }
    },
    // The procedure is not sent as a body, so it keeps every placed Work Item.
    readProcedure: () => readProjectPrecedent(sharedReader, { teamId, projectId }, { fitResponse: false }),
    readWorkItemsCompleteness: async () => {
      const workItems = await sharedReader.readWorkItems()
      if (workItems.incomplete || workItems.value.length > PROJECT_PRECEDENT_MAX_WORK_ITEMS) return 'incomplete'
      return workItems.beyondHierarchyLimit ? 'beyondNewCopyLimit' : 'complete'
    },
    readCalendarPolicy: () => readWorkspaceWorkItemCalendarPolicy(workspaceId, { teamId }),
    readSourceCalendarPolicies: async () => {
      const [workItems, pastProject] = await Promise.all([
        sharedReader.readWorkItems(),
        readWorkspaceWorkItemCalendarPolicy(workspaceId, { teamId, projectId }),
      ])
      return {
        byWorkItemId: new Map(workItems.value.flatMap((workItem): [string, WorkItemScheduleCalendarPolicy][] =>
          workItem.calendarPolicy ? [[workItem.id, workItem.calendarPolicy]] : [])),
        project: pastProject,
      }
    },
    planWorkItems: (template, startDate, calendarPolicy) => {
      const workItems = expandProjectTemplateWorkItems(template, startDate, calendarPolicy)
      const endDate = workItems.map((workItem) => workItem.schedule.endDate).sort().at(-1)
      return { workItems, ...(endDate ? { endDate } : {}) }
    },
    preflightWorkItems: async (workItems) => {
      await preflightProjectTemplateWorkItems(principal, teamId, workItems)
      await requireTeamOutlineRoom(workspaceId, teamId, workItems.length)
    },
    listProjectsWithIdPrefix: async (prefix) => {
      // Project IDs are reserved across Teams, so every Team is searched, archived Projects too:
      // an archived copy still holds its key.
      const directory = await workspaceDependencies.projectDirectory.getDirectoryAdministration(workspaceId)
      return directory.teams.flatMap((team) => team.projects)
        .filter((candidate) => candidate.id.startsWith(prefix))
        .map((candidate) => ({
          id: candidate.id,
          name: candidate.nameJa,
          ...(candidate.archivedAt === undefined ? {} : { archived: true }),
        }))
    },
    createProposedProject: async (copyId, name) => {
      const existing = await findProjectTemplateProject(workspaceId, teamId, copyId)
      resumedCopy = existing !== undefined
      if (existing) return { id: existing.id, name: existing.name }
      // The precedent was read as closed, but may be reopened before the Project commits.
      const precedentClosed = await workspaceDependencies.projectDirectory.createClosedProjectConditionCheck?.(
        workspaceId,
        teamId,
        projectId,
      )
      let created: Awaited<ReturnType<typeof workspaceDependencies.projectDirectory.createProject>>['project']
      try {
        ({ project: created } = await workspaceDependencies.projectDirectory.createProject(
          workspaceId,
          teamId,
          { name, lifecycleState: 'proposed', idempotencyResourceId: copyId },
          { userKey: principal.userKey, workspaceMemberVersion: principal.workspaceMember.version },
          createApiMutationContext(c, principal, { teamId, precedentProjectId: projectId, ...request }, copyId),
          // An Enterprise grant revoked since the route was authorized rejects the Project itself,
          // not only the charter and Work Items written after it.
          [
            ...(principal.enterprisePermissions === undefined ? [] : createEnterpriseAuthorizationConditionChecks(principal)),
            ...(precedentClosed ? [precedentClosed] : []),
          ],
        ))
      } catch (error) {
        // A precedent reopened meanwhile fails the creation on its check; say so, as before reading it.
        const precedent = await workspaceDependencies.projectDirectory.getProjectCharter(workspaceId, teamId, projectId)
        if (precedent.lifecycleState !== 'closed') {
          throw new PrecedentCopyError('InvalidPrecedentCopy', 'Only a closed Project can be copied.')
        }
        throw error
      }
      writer = await readCopyWriterAfterProjectCreation(principal)
      return { id: created.id, name: created.name }
    },
    readCharter: async (newProjectId) => {
      const state = await workspaceDependencies.projectDirectory.getProjectCharter(workspaceId, teamId, newProjectId)
      return {
        revision: state.revision,
        ...(state.charter.precedentProjectId ? { precedentProjectId: state.charter.precedentProjectId } : {}),
        ...(state.lifecycleState === 'archived' ? { archived: true } : {}),
      }
    },
    saveCharter: async (newProjectId, expectedRevision, charter) => {
      // The write is guarded by the revision the copy read, so a charter changed since fails it.
      // A charter members saved keeps its people as saved, since the copy names nobody new.
      const directory = workspaceDependencies.projectDirectory
      const [stored, saved] = await Promise.all([
        directory.getProjectCharter(workspaceId, teamId, newProjectId),
        directory.isProjectCharterSaved?.(workspaceId, teamId, newProjectId),
      ])
      const charterSaved = saved ?? stored.revision > 0
      await saveProjectCharterFromPrecedent(c, writer, teamId, newProjectId, {
        expectedRevision,
        charter: mergePrecedentCopyCharter({ charter: stored.charter, saved: charterSaved }, charter),
      }, projectId, charterSaved)
    },
    // The Project ID is the copy's ID, so the Work Item IDs derive from the key and the input too.
    createWorkItems: async (newProjectId, workItems) => {
      // Placing a Work Item commits only while the charter does not name the precedent, so once
      // any attempt with the key finished, a concurrent one cannot undo what members moved since.
      const unfinished = await workspaceDependencies.projectDirectory.createProjectCharterWithoutPrecedentConditionCheck?.(
        workspaceId,
        teamId,
        newProjectId,
      )
      return (await createProjectTemplateWorkItems(
        c,
        writer,
        { id: newProjectId },
        teamId,
        newProjectId,
        workItems,
        [
          ...(unfinished ? [unfinished] : []),
          // A Team archived after the Work Items were created stops the placements too.
          ...(await workspaceDependencies.projectDirectory.createActiveReferenceConditionChecks?.(workspaceId, teamId) ?? []),
        ],
        // The copy's own Work Items may take the Team past the usual WBS limit, as on a resume.
        WORK_ITEM_HIERARCHY_MAX_ITEMS + PRECEDENT_COPY_MAX_WORK_ITEMS,
        // A copy is recorded as finished once it returns, so it fails instead of leaving its
        // steps unplaced; a retry with the same key places them once the WBS can be read.
        true,
        // Only a copy whose Project already existed may have created Work Items.
        resumedCopy,
      )).workItemIds.length
    },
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
 * Refuses a new copy that would take the Team past the Work Items its outline can list, which
 * would leave the Team's outline unreadable. A resumed copy is not checked: it may already have
 * taken the Team past the limit with its own Work Items.
 *
 * @param workspaceId - Workspace directory ID.
 * @param teamId - Team the copy adds Work Items to.
 * @param count - Work Items the copy creates.
 * @throws PrecedentCopyError `InvalidPrecedentCopy` when the Team has no room for them.
 */
async function requireTeamOutlineRoom(workspaceId: string, teamId: string, count: number) {
  const readEntries = workItemDependencies.teamIssues.getTeamHierarchyEntries
  if (!readEntries) return
  let listed: number
  try {
    listed = (await readEntries.call(workItemDependencies.teamIssues, workspaceId, teamId, WORK_ITEM_HIERARCHY_MAX_ITEMS)).length
  } catch (error) {
    // A Team that grew past the limit since its WBS was read has no room either.
    if (!(error instanceof ProjectDataError) || error.status !== 413) throw error
    listed = WORK_ITEM_HIERARCHY_MAX_ITEMS + 1
  }
  if (listed + count <= WORK_ITEM_HIERARCHY_MAX_ITEMS) return
  throw new PrecedentCopyError(
    'InvalidPrecedentCopy',
    `The Team can list at most ${WORK_ITEM_HIERARCHY_MAX_ITEMS} Work Items in its outline. Choose fewer steps.`,
  )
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
