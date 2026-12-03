import useSWR from 'swr'
import { getMyCalendarTimeOff } from '../api/calendarTimeOff'

/**
 * Loads the signed-in member's calendars and the time off read from them.
 *
 * @param accessToken - Access token of the signed-in member.
 * @returns The SWR state of the member's calendar time off.
 */
export function useMyCalendarTimeOffQuery(accessToken: string) {
  return useSWR(
    ['calendar-time-off', accessToken] as const,
    ([, token]) => getMyCalendarTimeOff(token),
    { shouldRetryOnError: false },
  )
}
