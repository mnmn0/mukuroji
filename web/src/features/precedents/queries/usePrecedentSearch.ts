import useSWR from 'swr'
import { PrecedentSearchApiError, searchPrecedents } from '../api/precedents'

/** Searches are asked for explicitly, so a cached result is not searched again on focus or reconnect. */
const precedentSearchQueryConfig = {
  revalidateIfStale: false,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
} as const

/**
 * Searches closed Projects for the question in the address (ADR 0136).
 *
 * @param accessToken - Access token of the member, or `undefined` before sign-in.
 * @param question - Question from the address; blank searches nothing.
 * @param onAuthenticatedApiError - Receives 401 and 403 failures for the Workspace session guard.
 * @returns SWR state of the search.
 */
export function usePrecedentSearch(
  accessToken: string | undefined,
  question: string | undefined,
  onAuthenticatedApiError?: (error: unknown) => void,
) {
  const trimmed = question?.trim()
  return useSWR(
    accessToken && trimmed ? ['precedent-search', accessToken, trimmed] as const : null,
    ([, token, asked]) => searchPrecedents(token, asked),
    {
      ...precedentSearchQueryConfig,
      onError: (error: unknown) => {
        if (error instanceof PrecedentSearchApiError && (error.status === 401 || error.status === 403)) {
          onAuthenticatedApiError?.(error)
        }
      },
    },
  )
}
