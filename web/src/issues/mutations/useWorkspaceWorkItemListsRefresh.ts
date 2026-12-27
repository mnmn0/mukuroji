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
 * Refreshes the Workspace Work Item lists after a Work Item page saved a change. The tasks plan
 * reads these lists, and a list read moments ago is reused for ten seconds, so going back to the
 * plan would show the Work Item as it was. The entries are cleared as well as read again, as the
 * page that changed the Work Item does not read them itself.
 *
 * @returns A function that refreshes the lists, and settles once they are read or cleared.
 */
export function useWorkspaceWorkItemListsRefresh() {
  const { mutate } = useSWRConfig()
  return useCallback(
    () => mutate(isWorkspaceWorkItemListKey, undefined, { revalidate: true }).then(() => undefined),
    [mutate],
  )
}
