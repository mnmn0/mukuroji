import useSWR from 'swr'
import { getTeamWorkload } from '../api'
import type { CapacityWeek } from '../model/teamCapacity'

const workloadQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * Loads the weekly Team workload for the six weeks of the Team member screen.
 *
 * @param accessToken - Bearer token used for the read.
 * @param teamId - Team to read.
 * @param range - Six-week range from `createTeamCapacityRange`, or undefined until the week start is known.
 * @param enabled - Whether the query may run.
 * @returns The SWR state of the weekly snapshot and its cache key.
 */
export function useTeamWorkload(
  accessToken: string | undefined,
  teamId: string | undefined,
  range: CapacityWeek | undefined,
  enabled: boolean,
) {
  const key = accessToken && teamId && range && enabled
    ? ['team-workload', accessToken, teamId, range.fromDate, range.toDate] as const
    : null
  const query = useSWR(
    key,
    ([, token, currentTeamId, fromDate, toDate]) =>
      getTeamWorkload(token, currentTeamId, { fromDate, toDate, granularity: 'week' }),
    workloadQueryConfig,
  )
  return { ...query, key }
}
