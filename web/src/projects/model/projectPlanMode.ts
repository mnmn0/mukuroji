import { createTeamIssuesPath } from '../../shared/routing/paths'

/**
 * Query parameters that open one Work Item or the create form. A Project's plan tab has no Work
 * Item list of its own, so it sends them on to the owning Team's page.
 */
const projectPlanWorkItemParameters = ['issueId', 'create']

/**
 * Tells whether a Project plan tab URL asks for a Work Item or the create form, which the tab
 * sends on to the owning Team's page.
 *
 * @param search - Query string of the plan tab URL, with or without the leading `?`.
 * @returns Whether the URL opens a Work Item or the create form.
 */
export function opensProjectPlanWorkItem(search: string): boolean {
  const searchParams = new URLSearchParams(search)
  return projectPlanWorkItemParameters.some((name) => searchParams.has(name))
}

/**
 * Finds where a Project plan tab URL that opens a Work Item or the create form goes: the Work
 * Item's page, with every target the link names such as a comment or a collaboration item, or the
 * create form starting in the Project, on the owning Team's page.
 *
 * @param search - Query string of the plan tab URL, with or without the leading `?`.
 * @param projectId - Project of the plan tab.
 * @param teamId - Team that owns the Project.
 * @returns The Team page path with its query.
 */
export function createProjectPlanWorkItemTarget(search: string, projectId: string, teamId: string): string {
  const searchParams = new URLSearchParams(search)
  const issueId = searchParams.get('issueId')
  if (issueId) {
    // The Work Item page reads the rest, such as a comment or a collaboration item to focus.
    const next = new URLSearchParams(searchParams)
    for (const name of ['teamId', 'mode', 'create']) next.delete(name)
    return `${createTeamIssuesPath(teamId)}?${next.toString()}`
  }
  // Only `create` is left: the create form, starting in the Project.
  const query = new URLSearchParams({ create: '1', projectId })
  return `${createTeamIssuesPath(teamId)}?${query.toString()}`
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
