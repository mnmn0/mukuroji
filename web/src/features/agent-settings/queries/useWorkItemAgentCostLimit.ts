import type { WorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { useState } from 'react'
import useSWR from 'swr'
import { isArchivedScopeError } from '../api/errors'
import { runWithDeadline } from '../api/requestDeadline'
import { getWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'

/**
 * Interval for picking up a limit that agents reach, or that a manager changes, while the Work Item
 * stays open: the run history's regular interval, so the warning follows the runs that reached it.
 * Each read counts on from where the last one stopped and writes only when that position moves.
 */
const workItemAgentCostLimitRefreshInterval = 30_000

/**
 * Time one read of the limit may take, response body included. A read that never answers would keep a
 * save that waits for it in flight, and stop the periodic reads without a retry on display. It is the
 * same as for a save, and longer than the 20 seconds after which the Web API itself gives up.
 */
const workItemAgentCostLimitReadTimeoutMilliseconds = 30_000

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
 * Reads the limit on display again. It resolves once the result is shown, and rejects once a failure is.
 * The call itself starts the read and makes the query ignore the limit any older read still in flight returns, so a caller
 * waits for it only to speak of what it found: SWR's `mutate()` without data drops the marker of the older read and sets the new
 * one before it returns. A failure of the older read does not show either
 * (see {@link readLatestWorkItemAgentCostLimit}). When a later call replaces the read, such as the retry offered beside that failure, this one settles as the
 * latest read does instead of as its own. A save never passes a state here: only the query knows which of its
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
 * read as soon as it starts, so a replaced read that never ends does not hold it. Each query has its own:
 * a save waits only for reads started through the query it belongs to.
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

/** Reads of one Work Item's AI cost limit that are still in flight. */
type WorkItemAgentCostLimitReads = {
  /** How many of them have not ended. */
  inFlight: number
  /** The read started last; it settles as that read does. */
  latest?: Promise<WorkItemAgentCostLimitResponse>
}

/**
 * Reads in flight by access token, Team ID, and Work Item ID. It is shared as widely as the SWR cache they
 * fill: a read outlives the component that started it, so one that stalled before the Work Item was closed
 * must learn of a read started after it was opened again. An entry goes away with its last read.
 */
const workItemAgentCostLimitReads = new Map<string, WorkItemAgentCostLimitReads>()

/**
 * Reads the AI cost limit for the query. Every read ends within
 * {@link workItemAgentCostLimitReadTimeoutMilliseconds}. A read that fails after a later one of the same
 * target started ends as that later read does, whichever component started either: SWR ignores the value of
 * a replaced read but shows its failure, so a stalled read that reaches its deadline would otherwise cover
 * newer values with an error.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns The limit as this read, or the later one that replaced it, found it.
 */
export function readLatestWorkItemAgentCostLimit(
  accessToken: string,
  teamId: string,
  workItemId: string,
): Promise<WorkItemAgentCostLimitResponse> {
  const target = JSON.stringify([accessToken, teamId, workItemId])
  const reads = workItemAgentCostLimitReads.get(target) ?? { inFlight: 0 }
  workItemAgentCostLimitReads.set(target, reads)
  reads.inFlight += 1
  const settled: Promise<WorkItemAgentCostLimitResponse> = runWithDeadline(
    workItemAgentCostLimitReadTimeoutMilliseconds,
    (signal) => getWorkItemAgentCostLimit(accessToken, teamId, workItemId, signal),
  ).catch((error: unknown) => {
    if (reads.latest && reads.latest !== settled) return reads.latest
    throw error
  }).finally(() => {
    // The entry stays while an older read is in flight, even after the latest one ended.
    reads.inFlight -= 1
    if (reads.inFlight === 0) workItemAgentCostLimitReads.delete(target)
  })
  reads.latest = settled
  return settled
}

/** The fetcher of one query, and the start of a refresh that settles as the read it made does. */
type WorkItemAgentCostLimitDisplayReads = {
  /** Reads the limit for the query, as {@link readLatestWorkItemAgentCostLimit} does. */
  read: typeof readLatestWorkItemAgentCostLimit
  /**
   * Starts a read through the query. It ends once the result is on display, and rejects when the read failed.
   *
   * @param revalidate - Makes the query call `read` before it returns, and resolves once the result is shown.
   */
  start: (revalidate: () => Promise<unknown>) => Promise<unknown>
}

/**
 * Lets a refresh tell why its read failed. SWR's `mutate()` resolves with the older state when the read
 * fails, so the failure is taken from the read itself, which SWR starts before `mutate()` returns.
 *
 * @returns The fetcher and the start of a refresh, which belong to the same query.
 */
export function createWorkItemAgentCostLimitDisplayReads(): WorkItemAgentCostLimitDisplayReads {
  let started: Promise<WorkItemAgentCostLimitResponse> | undefined
  return {
    /**
     * Reads the limit and keeps the read for the refresh that caused it.
     *
     * @param accessToken - Session access token.
     * @param teamId - Team that owns the Work Item.
     * @param workItemId - Work Item ID.
     * @returns The limit as this read, or the later one that replaced it, found it.
     */
    read: (accessToken, teamId, workItemId) => {
      started = readLatestWorkItemAgentCostLimit(accessToken, teamId, workItemId)
      return started
    },
    /**
     * Starts a read through the query and settles as that read does, once the result is on display.
     *
     * @param revalidate - Makes the query read again.
     * @returns The limit read, or undefined when the query started no read.
     */
    start: async (revalidate) => {
      started = undefined
      const shown = revalidate()
      const read = started
      await shown
      return read
    },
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
  const [reads] = useState(createWorkItemAgentCostLimitDisplayReads)
  const { data, error, mutate } = useSWR(
    accessToken ? (['work-item-agent-cost-limit', accessToken, teamId, workItemId] as const) : null,
    ([, token, currentTeamId, currentWorkItemId]) => reads.read(token, currentTeamId, currentWorkItemId),
    workItemAgentCostLimitQueryConfig,
  )
  // SWR keeps one `mutate` for the life of the component and points it at the current key.
  const [refresh] = useState(() => createLatestWorkItemAgentCostLimitRefresh(() => reads.start(() => mutate())))
  return { data, error, refresh }
}
