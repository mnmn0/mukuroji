import useSWR from 'swr'
import { getMyTimeEntryCandidates } from '../api/timeEntryCandidates'
import { timeTrackingQueryConfig, timeTrackingQueryKeyRoot } from './timeTrackingQueryKeys'

/**
 * Loads the time candidates of a period: time the member has not recorded yet, suggested from
 * their own status changes and comments. A time tracking mutation reads them again, so a confirmed
 * candidate leaves once its day holds time.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param period - Inclusive start and exclusive end as ISO instants, and the timezone that splits days.
 * @param enabled - Whether the query may run.
 * @returns SWR state of the candidates.
 */
export function useMyTimeEntryCandidates(
  accessToken: string | undefined,
  period: { from: string; to: string; timeZone: string },
  enabled: boolean,
) {
  const key = accessToken && enabled
    ? [timeTrackingQueryKeyRoot, 'my-candidates', accessToken, period.from, period.to, period.timeZone] as const
    : null
  return useSWR(
    key,
    ([, , token, from, to, timeZone]) => getMyTimeEntryCandidates(token, { from, to, timeZone }),
    timeTrackingQueryConfig,
  )
}
