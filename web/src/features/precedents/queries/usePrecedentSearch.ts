import { useState } from 'react'
import useSWR from 'swr'
import { PrecedentSearchApiError, searchPrecedents } from '../api/precedents'

/** Searches are asked for explicitly, so a result is not searched again on focus or reconnect. */
const precedentSearchQueryConfig = {
  revalidateIfStale: false,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
} as const

/**
 * Searches closed Projects for the question in the address (ADR 0136).
 *
 * Each visit of the screen searches again, so access revoked since an earlier visit is checked by
 * the server before anything is shown; a cached result is never shown on its own.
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
  // Keys the cache to this visit of the screen.
  const [visit] = useState(() => crypto.randomUUID())
  const trimmed = question?.trim()
  return useSWR(
    accessToken && trimmed ? ['precedent-search', accessToken, trimmed, visit] as const : null,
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
