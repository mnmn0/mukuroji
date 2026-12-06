import useSWR from 'swr'
import { getWorkCalendar } from '../api/workCalendar'

/** SWR options for shared calendars; a failure stays visible instead of retrying silently. */
const workCalendarQueryConfig = {
  dedupingInterval: 30_000,
  revalidateOnFocus: false,
  shouldRetryOnError: false,
} as const

/** First element of every Team or Project calendar cache key. */
const workCalendarKeyPrefix = 'work-calendar'

/**
 * Matches the cache keys of {@link useWorkCalendar}, so a Workspace calendar change can refresh
 * every Team and Project calendar that inherits from it.
 *
 * @param key - SWR cache key.
 * @returns Whether the key belongs to a Team or Project calendar query.
 */
export function isWorkCalendarKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === workCalendarKeyPrefix
}

/**
 * Reads the calendar of a Team, or of one of its Projects, with the calendar new Work Items take.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team to read; reading is skipped without it.
 * @param projectId - Project to read; omitted for the Team calendar.
 * @param enabled - Whether the query may run.
 * @returns SWR state of the calendar.
 */
export function useWorkCalendar(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId?: string,
  enabled = true,
) {
  return useSWR(
    accessToken && teamId && enabled
      ? [workCalendarKeyPrefix, accessToken, teamId, projectId ?? ''] as const
      : null,
    ([, token, currentTeamId, currentProjectId]) =>
      getWorkCalendar(token, currentTeamId, currentProjectId || undefined),
    workCalendarQueryConfig,
  )
}
