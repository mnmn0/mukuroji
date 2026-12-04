import useSWR from 'swr'
import { loadWorkspaceWorkItems } from '../../../issues/queries/workspaceWorkItemLoader'
import type { MyWeekWorkItem } from '../model/myWeek'

/**
 * Loads the Work Items of the Teams where the member recorded time on a Work Item that is not one
 * of their own, so each time row can show the Work Item's key and title. Archived Work Items are
 * read too, since time recorded before archiving stays on the week.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamIds - Teams to read; nothing is read while empty.
 * @returns SWR state of the Work Items.
 */
export function useMyWeekWorkItems(accessToken: string | undefined, teamIds: readonly string[]) {
  const key = accessToken && teamIds.length > 0 ? ['my-week-work-items', accessToken, teamIds.join('\u0000')] as const : null
  return useSWR(key, async ([, token]): Promise<MyWeekWorkItem[]> => {
    const lists = await Promise.all(teamIds.map(async (teamId) => await loadWorkspaceWorkItems(token, true, { teamId })))
    return lists.flat().map((workItem) => ({
      id: workItem.id,
      teamId: workItem.teamId,
      title: workItem.title,
      ...(workItem.key === undefined ? {} : { key: workItem.key }),
      ...(workItem.assignedProjectId === undefined ? {} : { assignedProjectId: workItem.assignedProjectId }),
    }))
  }, { dedupingInterval: 10_000, shouldRetryOnError: false })
}
