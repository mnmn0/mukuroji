import { useEffect, useRef, useState } from 'react'
import useSWR from 'swr'
import type { AgentRunDispatchOptionsResponse } from '@mukuroji/contracts'
import { getAgentRunDispatchOptions } from '../api/agentRuns'

/** How often the options are read again while an earlier hand-off is pending. */
const pendingRefreshMilliseconds = 60_000

/**
 * Reads the options again every minute while an earlier hand-off is pending, and not otherwise.
 *
 * @param options - Options from the last read, if any.
 * @returns Refresh interval in milliseconds; 0 turns it off.
 */
export function pendingRefreshInterval(options: AgentRunDispatchOptionsResponse | undefined): number {
  return options && !options.available && options.blockedReason === 'dispatch-pending' ? pendingRefreshMilliseconds : 0
}

/**
 * Retries a failed read on the pending schedule while an earlier hand-off is pending, because SWR
 * skips interval reads while an error is cached. Other failures are not retried; the action offers
 * to read again. The retry looks at the options again when it runs, so a read that answered in the
 * meantime (the member read again and the hand-off is no longer pending) cancels it.
 *
 * @param readLastOptions - Reads the options from the last read that answered, if any.
 * @param revalidate - Reads the options again.
 * @param schedule - Runs the retry after a delay.
 * @returns Whether a retry was scheduled.
 */
export function retryWhilePending(
  readLastOptions: () => AgentRunDispatchOptionsResponse | undefined,
  revalidate: () => unknown,
  schedule: (run: () => void, delayMilliseconds: number) => unknown = setTimeout,
): boolean {
  const interval = pendingRefreshInterval(readLastOptions())
  if (interval === 0) return false
  schedule(() => {
    if (pendingRefreshInterval(readLastOptions()) !== 0) void revalidate()
  }, interval)
  return true
}

/**
 * Reads whether the signed-in member can hand a Work Item to a coding agent on GitHub Actions
 * (ADR 0147). The Work Item revision is part of the key, so a saved change to its status, assignee,
 * or Project reads the options again; the previous answer stays on screen while it loads, and
 * `isLoading` tells that it is not yet the answer for this revision. While a hand-off is pending the
 * options are read again every minute, also after a failed read, so the action comes back once the
 * server's 30-minute claim ends.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param revision - Saved revision of the Work Item.
 * @returns SWR state of the dispatch options.
 */
export function useAgentRunDispatchOptions(
  accessToken: string | undefined,
  teamId: string,
  workItemId: string,
  revision: number,
) {
  const lastOptions = useRef<AgentRunDispatchOptionsResponse>(undefined)
  // A number, not a function: SWR starts and stops its timer only when this value changes, so a
  // first read that answers pending starts it and the answer that ends pending stops it.
  const [refreshInterval, setRefreshInterval] = useState(0)
  const swr = useSWR(
    accessToken ? ['work-item-agent-dispatch-options', accessToken, teamId, workItemId, revision] as const : null,
    ([, token, currentTeamId, currentWorkItemId]) => getAgentRunDispatchOptions(token, currentTeamId, currentWorkItemId),
    {
      keepPreviousData: true,
      onErrorRetry: (_error, _key, _config, revalidate) => {
        retryWhilePending(() => lastOptions.current, revalidate)
      },
      refreshInterval,
    },
  )
  const { data } = swr
  // Follows the options on screen during render, whichever read or cache they came from.
  const nextRefreshInterval = pendingRefreshInterval(data)
  if (nextRefreshInterval !== refreshInterval) setRefreshInterval(nextRefreshInterval)
  useEffect(() => {
    lastOptions.current = data
  }, [data])
  return swr
}
