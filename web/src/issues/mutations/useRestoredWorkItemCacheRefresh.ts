import { useCallback } from 'react'
import { useSWRConfig } from 'swr'
import { isTeamWorkItemHierarchiesKeyFor } from '../../work-items/queries/useTeamWorkItemHierarchies'
import { createTeamIssueDetailKey, createTeamIssuesKey } from '../queries/useWorkItems'

/** Work Item whose restore the caches are refreshed for. */
export type RestoredWorkItemIdentity = {
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID. */
  id: string
}

/** Detail scopes the Work Item page and the Project list read a Work Item's detail under. */
const restoredDetailScopes = ['team-issue-detail', 'project-issue-detail'] as const

/**
 * Refreshes the Team list, the Team's hierarchies, and the detail of a Work Item after it was
 * restored, or a restore was sent. The entries are cleared as well as read again: an entry no screen reads now would keep
 * the archived Work Item and its old revision, and a screen opened within the reads' reuse
 * interval would show it, with its Restore button, and send edits against that revision.
 *
 * @param accessToken - Session bearer token the entries are keyed by.
 * @returns A function that refreshes the entries of one Work Item.
 */
export function useRestoredWorkItemCacheRefresh(accessToken: string | undefined) {
  const { mutate } = useSWRConfig()
  return useCallback(async (workItem: RestoredWorkItemIdentity) => {
    if (!accessToken) return
    await Promise.all([
      mutate(createTeamIssuesKey(accessToken, workItem.teamId, true), undefined, { revalidate: true }),
      mutate(createTeamIssuesKey(accessToken, workItem.teamId, false), undefined, { revalidate: true }),
      // Every read of the Team's hierarchy is cleared, not only one a screen shows now: a plan
      // emptied by the archive reads none, and the one it reads again once the Work Item is back
      // would otherwise be the tree from before the restore, without it.
      mutate((key) => isTeamWorkItemHierarchiesKeyFor(key, accessToken, workItem.teamId), undefined, { revalidate: true }),
      ...restoredDetailScopes.map((scope) => mutate(
        createTeamIssueDetailKey(accessToken, workItem.teamId, workItem.id, scope),
        undefined,
        { revalidate: true },
      )),
    ])
  }, [accessToken, mutate])
}
