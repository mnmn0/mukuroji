import { useCallback } from 'react'
import { useSWRConfig } from 'swr'

/**
 * Tells whether a cache key holds a Workspace Work Item list, which the tasks plan reads.
 *
 * @param key - Cache key supplied by the global mutator.
 * @returns Whether the key caches a Workspace Work Item list.
 */
function isWorkspaceWorkItemListKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === 'workspace-work-items'
}

/**
 * Tells whether an SWR cache key holds a planning snapshot, of any read scope.
 *
 * @param key - SWR cache key.
 * @returns Whether the key is one of the planning snapshot reads.
 */
function isPlanningSnapshotKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === 'planning-snapshot'
}

/**
 * Refreshes the Workspace Work Item lists after a Work Item page saved a change. The tasks plan
 * reads these lists, and a list read moments ago is reused for ten seconds, so going back to the
 * plan would show the Work Item as it was. The entries are cleared as well as read again, as the
 * page that changed the Work Item does not read them itself.
 *
 * The plan also takes its dependencies, conflicts, and critical path from the planning snapshots,
 * so those are read again too. They keep what they hold meanwhile, because the page that changed
 * the Work Item shows its own snapshot (and the access it grants) while the change settles.
 *
 * @returns A function that refreshes the lists and snapshots, and settles once they are read or cleared.
 */
export function useWorkspaceWorkItemListsRefresh() {
  const { mutate } = useSWRConfig()
  return useCallback(
    () => Promise.all([
      mutate(isWorkspaceWorkItemListKey, undefined, { revalidate: true }),
      // With no data given, the reads are only started again: a mounted one reads now, and the ten
      // seconds a read is reused for end, so the plan reads its snapshot when it opens.
      mutate(isPlanningSnapshotKey),
    ]).then(() => undefined),
    [mutate],
  )
}
