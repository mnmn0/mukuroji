/**
 * Builds the application-relative location of a Project's task screen or one of its Work Items.
 *
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @param workItemId - Work Item ID, for a Work Item link.
 * @returns Path of the Project's task screen.
 */
export function projectTaskHref(teamId: string, projectId: string, workItemId?: string): string {
  const query = new URLSearchParams({ teamId, ...(workItemId ? { issueId: workItemId } : {}) })
  return `/projects/${encodeURIComponent(projectId)}/issues?${query.toString()}`
}

/**
 * Builds the application-relative location of a past Project's procedure (#865).
 *
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @returns Path of the procedure screen.
 */
export function projectPrecedentHref(teamId: string, projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/precedent?${new URLSearchParams({ teamId }).toString()}`
}
