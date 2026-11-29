import type { WorkspaceAskCandidatesResponse } from '@mukuroji/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  useAiAssistanceController,
  type AiAssistanceController,
} from '../../ai-assistance/mutations/useAiAssistanceController'
import { findWorkspaceAskCandidates, WorkspaceAskApiError } from '../api/askCandidates'

/** Inputs of the question controller. */
export type WorkspaceAskControllerOptions = {
  /** Access token of the signed-in member, or `undefined` before sign-in. */
  accessToken: string | undefined
  /** Locale sent with the AI answer. */
  locale: Locale
  /** Visible label of the AI activity. */
  activityLabel: string
  /** Reports authentication failures to the Workspace session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
}

/** Source lookup and AI answer state of the question screen. */
export type WorkspaceAskController = {
  /** Result of the last source lookup. */
  candidates?: WorkspaceAskCandidatesResponse
  /** Whether the source lookup is running. */
  isSearching: boolean
  /** Whether the last source lookup failed. */
  hasSearchError: boolean
  /** Looks for the sources of a question and clears the previous answer. */
  search: (question: string) => void
  /** Asks the AI to answer the last looked-up question from its sources. */
  answer: () => void
  /** Drops the lookup and answer of a question the member has since edited. */
  clear: () => void
  /** AI generation state of the answer. */
  ai: AiAssistanceController
}

/**
 * Owns the question flow: the source lookup, which never calls an AI provider, and the AI
 * answer, which is generated only from the sources found and only when at least one was found.
 *
 * @param options - Session, locale, activity label, and the authentication failure handler.
 * @returns The controller.
 */
export function useWorkspaceAskController({
  accessToken,
  activityLabel,
  locale,
  onAuthenticatedApiError,
}: WorkspaceAskControllerOptions): WorkspaceAskController {
  const [askedQuestion, setAskedQuestion] = useState('')
  const [candidates, setCandidates] = useState<WorkspaceAskCandidatesResponse>()
  const [isSearching, setIsSearching] = useState(false)
  const [hasSearchError, setHasSearchError] = useState(false)
  const abortRef = useRef<AbortController | undefined>(undefined)
  const ai = useAiAssistanceController({ accessToken, activityLabel, onAuthenticatedApiError })
  const { generate, reset } = ai

  useEffect(() => () => abortRef.current?.abort(), [])

  const search = useCallback((question: string) => {
    const trimmed = question.trim()
    if (!accessToken || !trimmed) return
    abortRef.current?.abort()
    const abort = new AbortController()
    abortRef.current = abort
    reset()
    setIsSearching(true)
    setHasSearchError(false)
    setCandidates(undefined)
    setAskedQuestion(trimmed)
    findWorkspaceAskCandidates(accessToken, trimmed, abort.signal).then(
      (result) => {
        if (abort.signal.aborted) return
        setCandidates(result)
        setIsSearching(false)
      },
      (error: unknown) => {
        if (abort.signal.aborted) return
        setIsSearching(false)
        if (error instanceof WorkspaceAskApiError && (error.status === 401 || error.status === 403)) {
          onAuthenticatedApiError?.(error)
        }
        setHasSearchError(true)
      },
    )
  }, [accessToken, onAuthenticatedApiError, reset])

  const clear = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = undefined
    reset()
    setIsSearching(false)
    setHasSearchError(false)
    setCandidates(undefined)
    setAskedQuestion('')
  }, [reset])

  const answer = useCallback(() => {
    if (!candidates || candidates.candidates.length === 0) return
    void generate({
      locale,
      question: askedQuestion,
      sources: candidates.candidates.map((candidate) => candidate.source),
      task: 'ask',
    })
  }, [askedQuestion, candidates, generate, locale])

  return {
    ...(candidates ? { candidates } : {}),
    isSearching,
    hasSearchError,
    search,
    answer,
    clear,
    ai,
  }
}
