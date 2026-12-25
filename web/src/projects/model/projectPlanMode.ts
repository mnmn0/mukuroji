import { projectPlanListView, projectPlanViewParameter } from '../../shared/routing/paths'

/**
 * Query parameters that open one Work Item or the create form on a Project's plan tab. The tab
 * shows the Work Item list's detail and create form for them, and the plan otherwise.
 */
const projectPlanListParameters = ['issueId', 'create', 'commentId', 'rootCommentId']

/** Matches the path of a Project's plan tab, with or without a trailing slash. */
const projectPlanPathPattern = /^\/projects\/([^/]+)\/plan\/?$/u

/**
 * Tells whether a Project plan tab URL asks for the Work Item list instead of the plan: `mode=list`,
 * which the list's own links carry, or a Work Item or the create form.
 *
 * @param search - Query string of the plan tab URL, with or without the leading `?`.
 * @returns Whether the URL names list mode or opens something only the Work Item list shows.
 */
export function opensProjectPlanList(search: string): boolean {
  const searchParams = new URLSearchParams(search)
  return namesProjectPlanList(search) || projectPlanListParameters.some((name) => searchParams.has(name))
}

/**
 * Tells whether a Project plan tab URL names list mode itself with `mode=list`.
 *
 * @param search - Query string of the plan tab URL, with or without the leading `?`.
 * @returns Whether the URL carries `mode=list`.
 */
export function namesProjectPlanList(search: string): boolean {
  return new URLSearchParams(search).get(projectPlanViewParameter) === projectPlanListView
}

/**
 * Decodes the Project ID segment of a plan tab path, keeping a malformed escape as written.
 *
 * @param segment - Path segment as it appears in the URL.
 * @returns The Project ID.
 */
function decodeProjectId(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * Tells whether a path is a Project's plan tab.
 *
 * @param pathname - Location path.
 * @returns Whether the path opens a Project's plan tab.
 */
export function isProjectPlanPath(pathname: string): boolean {
  return projectPlanPathPattern.test(pathname)
}

/** A Team and the Projects it owns, as far as the plan tab needs them to tell owners apart. */
export interface ProjectPlanOwnerTeam {
  /** Team ID. */
  id: string
  /** Projects the Team owns. */
  projects: readonly {
    /** Project ID. */
    id: string
  }[]
}

/**
 * Tells whether a location shows a Project plan tab's Work Item list: the URL asks for it, or
 * the Project has more than one owning Team and the URL names none of them, so only the list,
 * which shows every owner's Work Items, can open it.
 *
 * @param location - Path and query string of the location.
 * @param teams - Teams of the Workspace with the Projects they own.
 * @returns Whether the location is a Project plan tab that shows the Work Item list.
 */
export function showsProjectPlanList(
  location: { pathname: string, search: string },
  teams: readonly ProjectPlanOwnerTeam[],
): boolean {
  const match = projectPlanPathPattern.exec(location.pathname)
  const encodedProjectId = match?.[1]
  if (encodedProjectId === undefined) return false
  if (opensProjectPlanList(location.search)) return true
  const projectId = decodeProjectId(encodedProjectId)
  const teamId = new URLSearchParams(location.search).get('teamId') || undefined
  const owners = teams.filter((team) =>
    (!teamId || team.id === teamId) && team.projects.some((project) => project.id === projectId))
  return owners.length > 1
}

/**
 * Adds `mode=list` to the query the Work Item list writes while it is shown on a Project's plan
 * tab, so the URL keeps naming the list after the list drops a parameter that opened it, such as
 * `create`. Other paths keep the query as it is.
 *
 * @param pathname - Path the list is shown on.
 * @param searchParams - Query the list is about to write.
 * @returns The query to write.
 */
export function keepProjectPlanListView(pathname: string, searchParams: URLSearchParams): URLSearchParams {
  if (!isProjectPlanPath(pathname)) return searchParams
  const next = new URLSearchParams(searchParams)
  next.set(projectPlanViewParameter, projectPlanListView)
  return next
}

/**
 * Names the Team whose plan a Project plan tab shows, keeping the query's other parameters.
 *
 * @param search - Query string of the plan tab URL, with or without the leading `?`.
 * @param teamId - Team whose plan is shown.
 * @returns The query string, with its leading `?`, that carries `teamId`.
 */
export function withProjectPlanTeam(search: string, teamId: string): string {
  const searchParams = new URLSearchParams(search)
  searchParams.set('teamId', teamId)
  return `?${searchParams.toString()}`
}
