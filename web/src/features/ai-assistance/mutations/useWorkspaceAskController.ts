import type { WorkspaceAskCandidatesResponse } from '@mukuroji/contracts'
import { useCallback } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  useAiAssistanceController,
  type AiAssistanceController,
} from './useAiAssistanceController'
import { WorkspaceAskApiError } from '../api/askCandidates'
import { useWorkspaceAskCandidates } from '../queries/useWorkspaceAskCandidates'

/** Inputs of the question controller. */
export type WorkspaceAskControllerOptions = {
  /** Access token of the signed-in member, or `undefined` before sign-in. */
  accessToken: string | undefined
  /** Question whose sources are looked up, from the address; blank looks nothing up. */
  question: string | undefined
  /** Locale sent with the AI answer. */
  locale: Locale
  /** Visible label of the AI activity. */
  activityLabel: string
  /** Reports authentication failures to the Workspace session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Runs after every finished lookup, so a repeated search can be announced again. */
  onLookupCompleted?: (candidates: WorkspaceAskCandidatesResponse) => void
}

/** Source lookup and AI answer state of the question screen. */
export type WorkspaceAskController = {
  /** Sources found for the question. */
  candidates?: WorkspaceAskCandidatesResponse
  /** Whether the source lookup is running. */
  isSearching: boolean
  /** Whether the last source lookup failed. */
  hasSearchError: boolean
  /** Looks the same question up again and clears the answer. */
  retry: () => void
  /** Asks the AI to answer the question from its sources. */
  answer: () => void
  /** AI generation state of the answer. */
  ai: AiAssistanceController
}

/**
 * Owns the question flow for one question: the source lookup, which never calls an AI provider,
 * and the AI answer, which is generated only from the sources found and only when at least one
 * was found. A new question gets a new controller (the screen is keyed by the question).
 *
 * @param options - Session, question, locale, activity label, and the authentication failure handler.
 * @returns The controller.
 */
export function useWorkspaceAskController({
  accessToken,
  activityLabel,
  locale,
  onAuthenticatedApiError,
  onLookupCompleted,
  question,
}: WorkspaceAskControllerOptions): WorkspaceAskController {
  const lookup = useWorkspaceAskCandidates(accessToken, question, {
    onError: (error) => {
      if (error instanceof WorkspaceAskApiError && (error.status === 401 || error.status === 403)) {
        onAuthenticatedApiError?.(error)
      }
    },
    ...(onLookupCompleted ? { onSuccess: onLookupCompleted } : {}),
  })
  const ai = useAiAssistanceController({ accessToken, activityLabel, onAuthenticatedApiError })
  const { generate, reset } = ai
  const { error, mutate } = lookup
  // A failed lookup never leaves earlier sources on screen or in an answer.
  const candidates = error === undefined ? lookup.data : undefined

  const retry = useCallback(() => {
    reset()
    // Drops the earlier sources before looking up again, so a failed retry cannot reuse them.
    void mutate(undefined)
  }, [mutate, reset])

  const answer = useCallback(() => {
    const asked = question?.trim()
    if (!asked || !candidates || candidates.candidates.length === 0) return
    void generate({
      locale,
      question: asked,
      sources: candidates.candidates.map((candidate) => candidate.source),
      task: 'ask',
    })
  }, [candidates, generate, locale, question])

  return {
    ...(candidates ? { candidates } : {}),
    isSearching: lookup.isValidating,
    hasSearchError: error !== undefined,
    retry,
    answer,
    ai,
  }
}
