import useSWR from 'swr'
import { getAvailabilityOutlook } from '../api/calendarTimeOff'

/**
 * Loads the signed-in member's working time for one week.
 *
 * @param accessToken - Access token of the signed-in member.
 * @param weekStart - First date of the week; next week when omitted.
 * @returns The SWR state of the outlook.
 */
export function useAvailabilityOutlookQuery(accessToken: string, weekStart?: string) {
  return useSWR(
    ['availability-outlook', accessToken, weekStart ?? 'next'] as const,
    ([, token]) => getAvailabilityOutlook(token, weekStart),
    { shouldRetryOnError: false },
  )
}
