import type { MessageKey } from '../../shared/i18n/i18n'
import type { ProjectDirectoryProject, ProjectDirectoryTeam } from '../api/directory'
import type { ProjectTabSlug } from '../../shared/routing/paths'

/** One tab of a Project, in the order the tab bar shows it. */
export type ProjectTab = {
  /** URL segment after `/projects/:projectId/`. */
  slug: ProjectTabSlug
  /** Message key of the tab label. */
  labelKey: MessageKey
}

/** The eight Project tabs, in display order. */
export const PROJECT_TABS: readonly ProjectTab[] = [
  { slug: 'overview', labelKey: 'projects.tabs.overview' },
  { slug: 'plan', labelKey: 'projects.tabs.plan' },
  { slug: 'records', labelKey: 'projects.tabs.records' },
  { slug: 'documents', labelKey: 'projects.tabs.documents' },
  { slug: 'weekly-report', labelKey: 'projects.tabs.weeklyReport' },
  { slug: 'budget', labelKey: 'projects.tabs.budget' },
  { slug: 'deliverables', labelKey: 'projects.tabs.deliverables' },
  { slug: 'members', labelKey: 'projects.tabs.members' },
]

/**
 * Reads the Project tab named by a URL segment.
 *
 * @param segment - Path segment after the Project ID.
 * @returns The tab, or `undefined` when the segment names none.
 */
export function findProjectTab(segment: string | undefined): ProjectTab | undefined {
  return PROJECT_TABS.find((tab) => tab.slug === segment)
}

/**
 * Finds the Team whose Project a Project tab shows. The `teamId` query names it; without one,
 * the only Team that lists the Project is used, so a link that left the Team out still opens.
 *
 * @param teams - Readable Teams and their Projects.
 * @param projectId - Project ID from the route.
 * @param teamId - Team ID from the query, when present.
 * @returns The Team and Project, or `undefined` when the query names no Team that lists the
 *   Project, or several Teams list it and the query names none.
 */
export function resolveProjectTabsTarget(
  teams: readonly ProjectDirectoryTeam[],
  projectId: string,
  teamId: string | undefined,
): { team: ProjectDirectoryTeam; project: ProjectDirectoryProject } | undefined {
  // An empty query value, such as `?teamId=`, names no Team.
  const requestedTeamId = teamId === '' ? undefined : teamId
  const candidates = teams.filter((team) =>
    (requestedTeamId === undefined || team.id === requestedTeamId)
    && team.projects.some((project) => project.id === projectId))
  const [team] = candidates
  if (!team || candidates.length > 1) return undefined
  const project = team.projects.find((candidate) => candidate.id === projectId)
  return project ? { team, project } : undefined
}

/**
 * Lists the readable Teams that list a Project, for choosing one when a tab cannot tell which
 * Team's Project to show.
 *
 * @param teams - Readable Teams and their Projects.
 * @param projectId - Project ID from the route.
 * @returns Each Team and its Project of that ID, in directory order.
 */
export function listProjectTeams(
  teams: readonly ProjectDirectoryTeam[],
  projectId: string,
): { team: ProjectDirectoryTeam; project: ProjectDirectoryProject }[] {
  return teams.flatMap((team) => {
    const project = team.projects.find((candidate) => candidate.id === projectId)
    return project ? [{ team, project }] : []
  })
}
