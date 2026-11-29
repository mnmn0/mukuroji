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
  /** One failure, for the shell's session error handling. */
  error?: unknown
}

/**
 * Reads the first page of the Factory board of each Team the member has Work Items in.
 *
 * A Team whose board fails is reported instead of failing the others.
 *
 * @param accessToken - Session access token.
 * @param teamIds - Teams to read, sorted so the cache key stays stable.
 * @param enabled - Whether the Workspace may load data.
 * @returns The SWR state of the boards.
 */
export function useHomeAgentRunBoards(
  accessToken: string | undefined,
  teamIds: readonly string[],
  enabled: boolean,
) {
  return useSWR(
    enabled && accessToken && teamIds.length > 0 ? ['home-agent-run-boards', accessToken, ...teamIds] as const : null,
    async ([, token, ...ids]): Promise<HomeAgentRunBoards> => {
      const results = await Promise.allSettled(ids.map((teamId) => getTeamAgentRunBoard(token, teamId)))
      const boards: HomeAgentRunBoard[] = []
      const failedTeamIds: string[] = []
      let error: unknown
      results.forEach((result, index) => {
        const teamId = ids[index]
        if (teamId === undefined) return
        if (result.status === 'fulfilled') boards.push({ teamId, board: result.value })
        else {
          failedTeamIds.push(teamId)
          error ??= result.reason
        }
      })
      return {
        boards,
        failedTeamIds,
        incomplete: boards.some(({ board }) => board.activeRunsHasMore),
        ...(error === undefined ? {} : { error }),
      }
    },
    {
      dedupingInterval: 10_000,
      keepPreviousData: true,
      refreshInterval: homeAgentRunsRefreshInterval,
      shouldRetryOnError: false,
    },
  )
}
