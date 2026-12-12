import { ProjectDataError, type ProjectAccessEntry } from '../../modules/directory'
import type { PrecedentSearchReader, PrecedentWorkItemSource } from '../../modules/precedent-search'
import { requireProjectCharterRead } from './project-charter-routes'
import { workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import {
  hasEnterprisePermissionAtResource,
  readLegacyProjectScopeAccesses,
  requireTeamPermission,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { createProjectReadCheck, readSummaryWorkItems } from '../shared/team-project-read'

/**
 * Creates the reads precedent search needs, bound to one caller (ADR 0136). The caller's legacy
 * Project ACLs are read at most once and shared by every Project check of the search.
 *
 * @param principal - Caller.
 * @returns Reads limited to what the caller may see.
 */
export function createPrecedentSearchReader(principal: WorkspacePrincipal): PrecedentSearchReader {
  let legacyAccesses: Promise<ProjectAccessEntry[]> | undefined
  /** Reads the caller's legacy Project ACLs once per search. */
  const readLegacyAccesses = () => (legacyAccesses ??= readLegacyProjectScopeAccesses(principal))
  return {
    /** Lists the Workspace's Teams from the directory, with each Project's English name as another name. */
    async listTeams() {
      const [japanese, english] = await Promise.all([
        workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja'),
        workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'en'),
      ])
      const englishNames = new Map(english.teams.flatMap((team) =>
        team.projects.map((project) => [`${team.id}/${project.id}`, project.name] as const)))
      return japanese.teams.map((team) => ({
        id: team.id,
        projects: team.projects.map((project) => {
          const englishName = englishNames.get(`${team.id}/${project.id}`)
          return {
            id: project.id,
            name: project.name,
            ...(project.lifecycleState ? { lifecycleState: project.lifecycleState } : {}),
            ...(englishName && englishName !== project.name ? { otherNames: [englishName] } : {}),
          }
        }),
      }))
    },
    /** Checks Enterprise `projects.read` and the charter read; hidden or missing Projects are unreadable. */
    async canReadProject(teamId, projectId) {
      try {
        if (!hasEnterpriseProjectRead(principal, teamId, projectId)) return false
        await requireProjectCharterRead(principal, teamId, projectId, readLegacyAccesses)
        return true
      } catch (error) {
        if (isHiddenOrMissing(error)) return false
        throw error
      }
    },
    /** Reads the current charters of a Team's Projects in one directory read. */
    readProjectCharters(teamId, projectIds) {
      return workspaceDependencies.projectDirectory.listProjectCharters(principal.directoryId, teamId, projectIds)
    },
    /** Lists the Team's saved retrospectives (ADR 0130). */
    listRetrospectives(teamId) {
      return workItemDependencies.projectRetrospectives.listTeam(principal.directoryId, teamId)
    },
    /** Reads the Work Items of the given closed Projects that the caller may read. */
    readWorkItems(teamId, projectIds) {
      return readClosedProjectWorkItems(principal, teamId, projectIds)
    },
  }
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
  const readableIds = new Set([...projectIds].filter((projectId) => canRead(projectId)))
  // Without a Project whose Work Items the caller may read, the Team's Work Items are not read at all.
  if (readableIds.size === 0) return { byProject: new Map() }
  let workItems
  try {
    workItems = await readSummaryWorkItems(
      principal,
      context,
      (projectId) => projectId !== undefined && readableIds.has(projectId),
    )
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 413) return {}
    throw error
  }
  const byProject = new Map<string, PrecedentWorkItemSource[]>([...readableIds].map((projectId) => [projectId, []]))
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
export function hasEnterpriseProjectRead(principal: WorkspacePrincipal, teamId: string, projectId: string): boolean {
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
export function isHiddenOrMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return error.status === 403 || error.status === 404
}
