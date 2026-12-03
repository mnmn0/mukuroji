import type { PrecedentSearchResponse } from '@mukuroji/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { PrecedentSearchApiError, searchPrecedents } from '../api/precedents'

/** Search state of the precedent screen. */
export type PrecedentSearchController = {
  /** Result of the last search. */
  result?: PrecedentSearchResponse
  /** Whether a search is running. */
  isSearching: boolean
  /** Whether the last search failed. */
  hasSearchError: boolean
  /** Searches closed Projects for a question, dropping the previous result. */
  search: (question: string) => void
  /** Drops the result of a question the member has since edited. */
  clear: () => void
}

/**
 * Owns the precedent search request: one at a time, the newest wins.
 *
 * @param accessToken - Access token of the member, or `undefined` before sign-in.
 * @param onAuthenticatedApiError - Reports authentication failures to the Workspace session guard.
 * @returns The controller.
 */
export function usePrecedentSearchController(
  accessToken: string | undefined,
  onAuthenticatedApiError?: (error: unknown) => void,
): PrecedentSearchController {
  const [result, setResult] = useState<PrecedentSearchResponse>()
  const [isSearching, setIsSearching] = useState(false)
  const [hasSearchError, setHasSearchError] = useState(false)
  const abortRef = useRef<AbortController | undefined>(undefined)

  useEffect(() => () => abortRef.current?.abort(), [])

  const search = useCallback((question: string) => {
    const trimmed = question.trim()
    if (!accessToken || !trimmed) return
    abortRef.current?.abort()
    const abort = new AbortController()
    abortRef.current = abort
    setIsSearching(true)
    setHasSearchError(false)
    setResult(undefined)
    searchPrecedents(accessToken, trimmed, abort.signal).then(
      (next) => {
        if (abort.signal.aborted) return
        setResult(next)
        setIsSearching(false)
      },
      (error: unknown) => {
        if (abort.signal.aborted) return
        setIsSearching(false)
        if (error instanceof PrecedentSearchApiError && (error.status === 401 || error.status === 403)) {
          onAuthenticatedApiError?.(error)
        }
        setHasSearchError(true)
      },
    )
  }, [accessToken, onAuthenticatedApiError])

  const clear = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = undefined
    setIsSearching(false)
    setHasSearchError(false)
    setResult(undefined)
  }, [])

  return { ...(result ? { result } : {}), isSearching, hasSearchError, search, clear }
}
