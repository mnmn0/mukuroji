import useSWR from 'swr'
import { getAvailabilityOutlook } from '../api/calendarTimeOff'

/**
 * Loads the signed-in member's working time for one week.
 *
 * Callers with the same token and week share one request through the SWR cache, so a page can
 * read the error of the outlook its field loads without loading it twice.
 *
 * @param accessToken - Access token of the signed-in member; nothing is loaded without one.
 * @param weekStart - First date of the week; next week when omitted.
 * @returns The SWR state of the outlook.
 */
export function useAvailabilityOutlookQuery(accessToken: string | undefined, weekStart?: string) {
  return useSWR(
    accessToken ? ['availability-outlook', accessToken, weekStart ?? 'next'] as const : null,
    ([, token]) => getAvailabilityOutlook(token, weekStart),
    { shouldRetryOnError: false },
  )
}
