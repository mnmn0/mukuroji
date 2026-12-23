import type { WorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { useState } from 'react'
import useSWR from 'swr'
import { isArchivedScopeError } from '../api/errors'
import { getWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'

/**
 * Interval for picking up a limit that agents reach, or that a manager changes, while the Work Item
 * stays open: the run history's regular interval, so the warning follows the runs that reached it.
 * Each read counts on from where the last one stopped and writes only when that position moves.
 */
const workItemAgentCostLimitRefreshInterval = 30_000

/**
 * SWR options for a Work Item's AI cost limit. Failures stay visible with a retry action instead of
 * retrying silently; SWR does not poll a hidden tab or a failed read.
 */
const workItemAgentCostLimitQueryConfig = {
  dedupingInterval: 10_000,
  refreshInterval: workItemAgentCostLimitRefreshInterval,
  shouldRetryOnError: false,
} as const

/**
 * Why the latest read of a Work Item's AI cost limit failed. `scope-archived` means its Team or Project
 * is archived, so reading again fails until that is restored; `failed` may pass on a retry.
 */
export type WorkItemAgentCostLimitLoadFailure = 'failed' | 'scope-archived'

/**
 * Classifies a failed read of a Work Item's AI cost limit.
 *
 * @param error - Error of the latest read, or undefined when it succeeded.
 * @param refusedForArchive - Whether the latest save was refused because the Team or Project is archived.
 * @returns The failure, or undefined when the latest read succeeded.
 */
export function readWorkItemAgentCostLimitLoadFailure(
  error: unknown,
  refusedForArchive: boolean,
): WorkItemAgentCostLimitLoadFailure | undefined {
  if (error === undefined) return undefined
  return isArchivedScopeError(error, refusedForArchive) ? 'scope-archived' : 'failed'
}

/**
 * Reads the limit on display again and resolves once the result, or its failure, is shown. The call itself
 * starts the read and makes the query ignore the limit any older read still in flight returns, so a caller
 * waits for it only to speak of what it found: SWR's `mutate()` without data drops the marker of the older read and sets the new
 * one before it returns. Only a failure of the older read can still show, until a read succeeds. When a
 * later call replaces the read, such as the retry offered beside that failure, this one resolves with the
 * latest read instead of its own. A save never passes a state here: only the query knows which of its
 * reads is the latest, so an answer that arrives late could otherwise replace a newer one.
 */
export type RefreshWorkItemAgentCostLimit = () => Promise<unknown>

/** One read started through a refresh, and the signal that a later read has replaced it. */
type LatestWorkItemAgentCostLimitRead = {
  /** Settles as the read does. */
  settled: Promise<PromiseSettledResult<unknown>>
  /** Resolves as soon as a later read replaces this one. */
  replaced: Promise<void>
  /** Marks this read as replaced. */
  markReplaced: () => void
}

/**
 * Makes every call that starts a read wait for the latest one. SWR ends a replaced read as soon as its own
 * request does, while the state on display is still the one from before. A waiter moves on to the later
 * read as soon as it starts, so a replaced read that never ends does not hold it.
 *
 * @param startRead - Starts a read that replaces the one in flight, and ends with it.
 * @returns Starts a read and settles as the latest read does.
 */
export function createLatestWorkItemAgentCostLimitRefresh(startRead: () => Promise<unknown>): RefreshWorkItemAgentCostLimit {
  let latest: LatestWorkItemAgentCostLimitRead | undefined
  return async () => {
    let markReplaced = () => {}
    const replaced = new Promise<void>((resolve) => {
      markReplaced = resolve
    })
    const started: LatestWorkItemAgentCostLimitRead = {
      settled: Promise.allSettled([startRead()]).then(([outcome]) => outcome),
      replaced,
      markReplaced,
    }
    latest?.markReplaced()
    latest = started
    let awaited = started
    for (;;) {
      const outcome = await Promise.race([awaited.settled, awaited.replaced.then(() => undefined)])
      if (latest === awaited && outcome !== undefined) {
        if (outcome.status === 'rejected') throw outcome.reason
        return outcome.value
      }
      awaited = latest ?? awaited
    }
  }
}

/** The Work Item's AI cost limit as last read, and how to read it again. */
export type WorkItemAgentCostLimitQuery = {
  /** State of the latest successful read, or undefined before one. */
  data: WorkItemAgentCostLimitResponse | undefined
  /** Error of the latest read, or undefined when it succeeded. */
  error: unknown
  /** Reads the limit again. Every such read goes through here, so a waiting save learns of a later one. */
  refresh: RefreshWorkItemAgentCostLimit
}

/**
 * Reads whether agents are stopped on one Work Item by its AI cost limit, and keeps it current while
 * the Work Item stays open.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns The Work Item's AI cost limit, the failure of the latest read, and how to read it again.
 */
export function useWorkItemAgentCostLimit(
  accessToken: string | undefined,
  teamId: string,
  workItemId: string,
): WorkItemAgentCostLimitQuery {
  const { data, error, mutate } = useSWR(
    accessToken ? (['work-item-agent-cost-limit', accessToken, teamId, workItemId] as const) : null,
    ([, token, currentTeamId, currentWorkItemId]) => getWorkItemAgentCostLimit(token, currentTeamId, currentWorkItemId),
    workItemAgentCostLimitQueryConfig,
  )
  // SWR keeps one `mutate` for the life of the component and points it at the current key.
  const [refresh] = useState(() => createLatestWorkItemAgentCostLimitRefresh(() => mutate()))
  return { data, error, refresh }
}
