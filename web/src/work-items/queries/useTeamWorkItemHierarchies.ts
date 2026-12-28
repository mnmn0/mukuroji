import { useCallback } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { loadTeamWorkItemHierarchies } from './teamWorkItemHierarchies'

// Reading several whole Team trees is heavy, so focusing the window does not re-read them.
const hierarchiesQueryConfig = {
  dedupingInterval: 5_000,
  revalidateOnFocus: false,
  shouldRetryOnError: false,
} as const

/**
 * Lists each Team ID once, sorted, so the same Teams share one cache entry in any order.
 *
 * @param teamIds - Team IDs, possibly repeated.
 * @returns Distinct Team IDs in ascending order.
 */
export function normalizeHierarchyTeamIds(teamIds: Iterable<string>): string[] {
  return [...new Set(teamIds)].filter(Boolean).sort()
}

/**
 * Builds the cache key of the hierarchies of several Teams.
 *
 * @param accessToken - Access token for the Work Item API.
 * @param teamIds - Teams whose hierarchies are read; repeats and order do not matter.
 * @returns The key, or `null` without a token or Team.
 */
export function createTeamWorkItemHierarchiesKey(
  accessToken: string | undefined,
  teamIds: Iterable<string>,
) {
  const normalizedTeamIds = normalizeHierarchyTeamIds(teamIds)
  return accessToken && normalizedTeamIds.length > 0
    ? ['team-work-item-hierarchies', accessToken, ...normalizedTeamIds] as const
    : null
}

/**
 * Tells whether a cache key holds hierarchies read with a token that include one Team, whichever
 * other Teams were read with it.
 *
 * @param key - Any SWR cache key.
 * @param accessToken - Access token the entry was read with.
 * @param teamId - Team whose hierarchy the entry must include.
 * @returns Whether the key is such an entry.
 */
export function isTeamWorkItemHierarchiesKeyFor(key: unknown, accessToken: string, teamId: string): boolean {
  return Array.isArray(key) &&
    key[0] === 'team-work-item-hierarchies' &&
    key[1] === accessToken &&
    key.slice(2).includes(teamId)
}

/**
 * Reads the hierarchies of every Team a cross-Team view shows.
 *
 * @param accessToken - Access token for the Work Item API.
 * @param teamIds - Teams whose hierarchies are read; repeats and order do not matter.
 * @param enabled - Whether the query runs.
 * @returns SWR state of the hierarchies; a Team that fails is reported in `errorsByTeam`.
 */
export function useTeamWorkItemHierarchies(
  accessToken: string | undefined,
  teamIds: Iterable<string>,
  enabled = true,
) {
  const key = enabled ? createTeamWorkItemHierarchiesKey(accessToken, teamIds) : null
  return useSWR(
    key,
    ([, token, ...currentTeamIds]) => loadTeamWorkItemHierarchies(currentTeamIds, token),
    hierarchiesQueryConfig,
  )
}

/**
 * Returns a function that reads the hierarchies of several Teams again into their own cache entry,
 * whether or not a screen still shows them, so a screen opened again within the deduplication
 * window does not show a tree from before a change.
 *
 * @returns Reads the Teams' hierarchies again and settles once the entry holds them.
 */
export function useTeamWorkItemHierarchiesRefresh() {
  const { mutate } = useSWRConfig()
  return useCallback(async (accessToken: string, teamIds: Iterable<string>) => {
    const key = createTeamWorkItemHierarchiesKey(accessToken, teamIds)
    if (!key) return
    const [, token, ...currentTeamIds] = key
    // The read replaces the entry when it lands, so a screen still showing it never goes blank.
    await mutate(key, loadTeamWorkItemHierarchies(currentTeamIds, token), { revalidate: false })
  }, [mutate])
}
