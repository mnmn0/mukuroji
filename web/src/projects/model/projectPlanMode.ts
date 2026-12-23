import { projectPlanListView, projectPlanViewParameter } from '../../shared/routing/paths'

/**
 * Query parameters that open one Work Item or the create form on a Project's plan tab. The tab
 * shows the Work Item list's detail and create form for them, and the plan otherwise.
 */
const projectPlanListParameters = ['issueId', 'create', 'commentId', 'rootCommentId']

/** Matches the path of a Project's plan tab, with or without a trailing slash. */
const projectPlanPathPattern = /^\/projects\/[^/]+\/plan\/?$/u

/**
 * Tells whether a Project plan tab URL asks for the Work Item list instead of the plan: `mode=list`,
 * which the list's own links carry, or a Work Item or the create form.
 *
 * @param search - Query string of the plan tab URL, with or without the leading `?`.
 * @returns Whether the URL names list mode or opens something only the Work Item list shows.
 */
export function opensProjectPlanList(search: string): boolean {
  const searchParams = new URLSearchParams(search)
  return searchParams.get(projectPlanViewParameter) === projectPlanListView
    || projectPlanListParameters.some((name) => searchParams.has(name))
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
