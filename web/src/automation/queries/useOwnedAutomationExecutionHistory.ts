import type { AutomationExecution } from '@mukuroji/contracts'
import { useMemo } from 'react'
import useSWRInfinite from 'swr/infinite'
import {
  loadOwnedAutomationExecutions,
  type OwnedAutomationExecutionPage,
} from './loadOwnedAutomationExecutions'

/** First element of every older Team run page key. */
const ownedExecutionHistoryKeyPrefix = 'automation-owned-execution-history'

/** Pages are read only on request and kept until reset, so no automatic revalidation runs. */
const ownedExecutionHistoryQueryConfig = {
  initialSize: 0,
  revalidateFirstPage: false,
  revalidateIfStale: false,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
} as const

/** Older runs of one Team, loaded page by page after the first page of the management data. */
export type OwnedAutomationExecutionHistory = {
  /** Older runs loaded so far, newest first. */
  executions: AutomationExecution[]
  /** Whether older history remains that {@link OwnedAutomationExecutionHistory.loadMore} can read. */
  hasMore: boolean
  /** Failure of the latest page read, if any. */
  error: unknown
  /** Reads the next page of older runs. */
  loadMore: () => Promise<void>
  /** Forgets the loaded pages; a page still loading is discarded when it arrives. */
  reset: () => void
}

/**
 * Loads a Team's older Automation runs on request, continuing after the first page.
 *
 * The pages live in their own cache entry, so refreshing the management data never competes with
 * them. A reset clears the entry, and SWR drops a page that was requested before the reset.
 *
 * @param accessToken - Automation API access token.
 * @param ownerTeamId - Team whose runs are read; nothing is read without it.
 * @param firstPageCursor - Cursor that the first page of the management data returned.
 * @returns The older runs, whether more remain, and the load and reset actions.
 */
export function useOwnedAutomationExecutionHistory(
  accessToken: string,
  ownerTeamId: string | undefined,
  firstPageCursor: string | undefined,
): OwnedAutomationExecutionHistory {
  const { data, error, mutate, setSize } = useSWRInfinite<OwnedAutomationExecutionPage>(
    (index, previous: OwnedAutomationExecutionPage | null) => {
      if (!ownerTeamId || !firstPageCursor) return null
      if (index === 0) return [ownedExecutionHistoryKeyPrefix, accessToken, ownerTeamId, firstPageCursor]
      return previous?.nextCursor
        ? [ownedExecutionHistoryKeyPrefix, accessToken, ownerTeamId, previous.nextCursor]
        : null
    },
    ([, token, teamId, cursor]: readonly [string, string, string, string]) =>
      loadOwnedAutomationExecutions(token, teamId, cursor),
    ownedExecutionHistoryQueryConfig,
  )
  const pages = data ?? []
  const lastPage = pages.at(-1)
  const executions = useMemo(() => (data ?? []).flatMap((page) => page.executions), [data])
  return {
    executions,
    hasMore: lastPage ? Boolean(lastPage.nextCursor) : Boolean(firstPageCursor),
    error,
    // Counting from the loaded pages lets a failed read be tried again instead of skipped.
    loadMore: async () => {
      await setSize(pages.length + 1)
    },
    reset: () => {
      void mutate(undefined, { revalidate: false })
      void setSize(0)
    },
  }
}
