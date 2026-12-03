import type { WorkspaceAskCandidatesResponse } from '@mukuroji/contracts'
import { useState } from 'react'
import useSWR from 'swr'
import { findWorkspaceAskCandidates } from '../api/askCandidates'

/** Lookups are asked for explicitly, so a result is not looked up again on focus or reconnect. */
const workspaceAskCandidatesQueryConfig = {
  revalidateIfStale: false,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
} as const

/** Callbacks of a source lookup. */
export type WorkspaceAskCandidatesCallbacks = {
  /** Receives a failed lookup, so authentication failures reach the session guard. */
  onError?: (error: unknown) => void
  /** Runs after every successful lookup, including one that found the same sources again. */
  onSuccess?: (candidates: WorkspaceAskCandidatesResponse) => void
}

/**
 * Looks up the sources of a question, which never calls an AI provider (ADR 0124).
 *
 * Each visit of the screen looks the question up again, so access revoked since an earlier visit
 * is checked by the server before anything is shown; a cached result is never shown on its own.
 *
 * @param accessToken - Access token of the member, or `undefined` before sign-in.
 * @param question - Question from the address; blank looks nothing up.
 * @param callbacks - Failure and success callbacks.
 * @returns SWR state of the candidates.
 */
export function useWorkspaceAskCandidates(
  accessToken: string | undefined,
  question: string | undefined,
  { onError, onSuccess }: WorkspaceAskCandidatesCallbacks = {},
) {
  // Keys the cache to this visit of the screen.
  const [visit] = useState(() => crypto.randomUUID())
  const trimmed = question?.trim()
  return useSWR(
    accessToken && trimmed ? ['workspace-ask-candidates', accessToken, trimmed, visit] as const : null,
    ([, token, asked]) => findWorkspaceAskCandidates(token, asked),
    { ...workspaceAskCandidatesQueryConfig, ...(onError ? { onError } : {}), ...(onSuccess ? { onSuccess } : {}) },
  )
}
