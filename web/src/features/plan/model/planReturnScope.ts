/** Query parameter that holds the scope of the tasks a Work Item page was opened from. */
const returnScopeParameter = 'tasksScope'

/** Query parameter that holds the Project of that scope, when it is a Project's tasks. */
const returnProjectParameter = 'tasksProjectId'

/**
 * Writes the scope of the tasks being left into a Work Item page's query, so the way back opens
 * the same tasks. The Team's own tasks need nothing written.
 *
 * @param destination - Query of the Work Item page being opened.
 * @param tasksSearchParams - Query of the tasks being left.
 */
export function writePlanReturnScope(destination: URLSearchParams, tasksSearchParams: URLSearchParams): void {
  const scope = tasksSearchParams.get('scope')
  const projectId = tasksSearchParams.get('projectId')
  if (scope === 'mine') destination.set(returnScopeParameter, 'mine')
  if (scope === 'project' && projectId) {
    destination.set(returnScopeParameter, 'project')
    destination.set(returnProjectParameter, projectId)
  }
}

/**
 * Builds the tasks path a Work Item page goes back to, in the scope it was opened from.
 *
 * @param tasksPath - Path of the Team's tasks.
 * @param searchParams - Query of the Work Item page.
 * @returns The tasks path, with the scope the page was opened from when there is one.
 */
export function createPlanReturnPath(tasksPath: string, searchParams: URLSearchParams): string {
  const query = new URLSearchParams()
  const scope = searchParams.get(returnScopeParameter)
  const projectId = searchParams.get(returnProjectParameter)
  if (scope === 'mine') query.set('scope', 'mine')
  if (scope === 'project' && projectId) {
    query.set('scope', 'project')
    query.set('projectId', projectId)
  }
  const search = query.toString()
  return search ? `${tasksPath}?${search}` : tasksPath
}

/**
 * Carries the scope the tasks were left from into another Work Item page's path.
 *
 * @param destinationPath - Path of the Work Item page.
 * @param searchParams - Query of the current Work Item page.
 * @returns The path with the same scope to go back to.
 */
export function preservePlanReturnScope(destinationPath: string, searchParams: URLSearchParams): string {
  const destination = new URL(destinationPath, 'https://mukuroji.invalid')
  for (const parameter of [returnScopeParameter, returnProjectParameter]) {
    destination.searchParams.delete(parameter)
    const value = searchParams.get(parameter)
    if (value !== null) destination.searchParams.set(parameter, value)
  }
  return `${destination.pathname}${destination.search}${destination.hash}`
}
