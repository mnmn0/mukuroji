import useSWR from 'swr'
import { findWorkspaceAskCandidates } from '../api/askCandidates'

/** Lookups are asked for explicitly, so a cached result is not looked up again on focus or reconnect. */
const workspaceAskCandidatesQueryConfig = {
  revalidateIfStale: false,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
} as const

/**
 * Looks up the sources of a question, which never calls an AI provider (ADR 0124).
 *
 * @param accessToken - Access token of the member, or `undefined` before sign-in.
 * @param question - Question from the address; blank looks nothing up.
 * @param onError - Receives a failed lookup, so authentication failures reach the session guard.
 * @returns SWR state of the candidates.
 */
export function useWorkspaceAskCandidates(
  accessToken: string | undefined,
  question: string | undefined,
  onError?: (error: unknown) => void,
) {
  const trimmed = question?.trim()
  return useSWR(
    accessToken && trimmed ? ['workspace-ask-candidates', accessToken, trimmed] as const : null,
    ([, token, asked]) => findWorkspaceAskCandidates(token, asked),
    { ...workspaceAskCandidatesQueryConfig, ...(onError ? { onError } : {}) },
  )
}
