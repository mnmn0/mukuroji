import useSWR from 'swr'
import type { TimeEntryStatus } from '@mukuroji/contracts'
import { listTimeEntries } from '../api/timeEntries'
import { timeTrackingQueryConfig, timeTrackingQueryKeyRoot } from './timeTrackingQueryKeys'

/**
 * Loads a Team's time entries in a period.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamId - Team that owns the entries.
 * @param period - Inclusive start and exclusive end as ISO instants.
 * @param filters - Optional member, lifecycle, and Work Item filters.
 * @param enabled - Whether the query may run.
 * @returns SWR state of the entries.
 */
export function useTimeEntries(
  accessToken: string | undefined,
  teamId: string | undefined,
  period: { from: string; to: string },
  filters: { userId?: string; status?: TimeEntryStatus; workItemId?: string } = {},
  enabled = true,
) {
  const key = accessToken && teamId && enabled
    ? [timeTrackingQueryKeyRoot, 'entries', accessToken, teamId, period.from, period.to, filters.userId ?? '', filters.status ?? '', filters.workItemId ?? ''] as const
    : null
  return useSWR(
    key,
    ([, , token, team, from, to, userId, status, workItemId]) => listTimeEntries(token, team, {
      from,
      to,
      ...(userId ? { userId } : {}),
      ...(status ? { status } : {}),
      ...(workItemId ? { workItemId } : {}),
    }),
    timeTrackingQueryConfig,
  )
}
