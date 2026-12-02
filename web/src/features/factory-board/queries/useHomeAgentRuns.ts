import useSWR from 'swr'
import { getTeamAgentRunBoard } from '../../../work-items/api/agentRuns'
import type { HomeAgentRunBoard } from '../model/homeAgentRuns'

/** How often Home reads the Factory boards again, in milliseconds. */
const homeAgentRunsRefreshInterval = 60_000

/** Factory boards read for Home, and the Teams whose board could not be read. */
export type HomeAgentRunBoards = {
  /** Boards that were read. */
  boards: HomeAgentRunBoard[]
  /** Teams whose board failed to load. */
  failedTeamIds: string[]
  /** Whether a board left active runs unread, so the list may be missing some. */
  incomplete: boolean
  /** Every board failure, so the shell can check each one for an expired session or a blocked network. */
  errors: unknown[]
}

/**
 * Reads the first page of the Factory board of each Team the member has Work Items in.
 *
 * A Team whose board fails is reported instead of failing the others. Once there is no Team to
 * read (the member's last task there moved away), the boards read before are dropped instead of
 * staying on screen without being refreshed.
 *
 * @param accessToken - Session access token.
 * @param teamIds - Teams to read, sorted so the cache key stays stable.
 * @param enabled - Whether the Workspace may load data.
 * @returns The boards, whether they are loading, the request failure, and a function that reads them again.
 */
export function useHomeAgentRunBoards(
  accessToken: string | undefined,
  teamIds: readonly string[],
  enabled: boolean,
) {
  const key = enabled && accessToken && teamIds.length > 0 ? ['home-agent-run-boards', accessToken, ...teamIds] as const : null
  const result = useSWR(
    key,
    async ([, token, ...ids]): Promise<HomeAgentRunBoards> => {
      const results = await Promise.allSettled(ids.map((teamId) => getTeamAgentRunBoard(token, teamId)))
      const boards: HomeAgentRunBoard[] = []
      const failedTeamIds: string[] = []
      const errors: unknown[] = []
      results.forEach((result, index) => {
        const teamId = ids[index]
        if (teamId === undefined) return
        if (result.status === 'fulfilled') boards.push({ teamId, board: result.value })
        else {
          failedTeamIds.push(teamId)
          errors.push(result.reason)
        }
      })
      return {
        boards,
        failedTeamIds,
        incomplete: boards.some(({ board }) => board.activeRunsHasMore),
        errors,
      }
    },
    {
      dedupingInterval: 10_000,
      keepPreviousData: true,
      refreshInterval: homeAgentRunsRefreshInterval,
      shouldRetryOnError: false,
    },
  )
  // keepPreviousData would otherwise keep showing the last boards after the query turns off.
  const error: unknown = result.error
  return {
    data: key === null ? undefined : result.data,
    error: key === null ? undefined : error,
    isLoading: key !== null && result.isLoading,
    /** Reads the boards again. */
    mutate: () => result.mutate(),
  }
}
