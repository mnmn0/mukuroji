import useSWR from 'swr'
import type { WorkspaceWeekStartDay } from '@mukuroji/contracts'
import { getTeamWorkload } from '../api'
import { isSnapshotOnWeekStart, type CapacityWeek } from '../model/teamCapacity'

const workloadQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/** Read failure for a snapshot bucketed on another week start than the columns, after the setting changed. */
export class WorkloadWeekStartChangedError extends Error {
  /** Creates the error. */
  constructor() {
    super('The Workspace week start changed while the workload was read.')
    this.name = 'WorkloadWeekStartChangedError'
  }
}

/**
 * Loads the weekly Team workload for the six weeks of the Team member screen.
 *
 * A snapshot bucketed on another week start than `weekStartDay` is rejected with
 * {@link WorkloadWeekStartChangedError}, so the screen offers a retry that reads the settings again.
 *
 * @param accessToken - Bearer token used for the read.
 * @param teamId - Team to read.
 * @param range - Six-week range from `createTeamCapacityRange`, or undefined until the week start is known.
 * @param weekStartDay - Week start the range was built with.
 * @param enabled - Whether the query may run.
 * @returns The SWR state of the weekly snapshot and its cache key.
 */
export function useTeamWorkload(
  accessToken: string | undefined,
  teamId: string | undefined,
  range: CapacityWeek | undefined,
  weekStartDay: WorkspaceWeekStartDay | undefined,
  enabled: boolean,
) {
  const key = accessToken && teamId && range && weekStartDay !== undefined && enabled
    ? ['team-workload', accessToken, teamId, range.fromDate, range.toDate, weekStartDay] as const
    : null
  const query = useSWR(
    key,
    async ([, token, currentTeamId, fromDate, toDate, currentWeekStartDay]) => {
      const snapshot = await getTeamWorkload(token, currentTeamId, { fromDate, toDate, granularity: 'week' })
      if (!isSnapshotOnWeekStart(snapshot, currentWeekStartDay)) throw new WorkloadWeekStartChangedError()
      return snapshot
    },
    workloadQueryConfig,
  )
  return { ...query, key }
}
