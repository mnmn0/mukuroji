import { useEffect, useMemo, useRef, useState } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import { usePrecedentSearchController } from '../mutations/usePrecedentSearchController'
import { PrecedentSearchView } from './PrecedentSearchView'

/** Inputs of the precedent search container. */
export type PrecedentSearchContainerProps = {
  /** Access token of the signed-in member, or `undefined` before sign-in. */
  accessToken: string | undefined
  /** Locale of the screen. */
  locale: Locale
  /** Reports authentication failures to the Workspace session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Question from the address, such as one typed in the search menu; it is searched once on arrival. */
  initialQuestion?: string
  /** Reports each question the member searches, so the address can keep it. */
  onQuestionSearched?: (question: string) => void
}

/**
 * Connects the precedent search screen to its controller.
 *
 * @param props - Session, locale, address question, and handlers.
 * @returns The precedent search screen.
 */
export function PrecedentSearchContainer({
  accessToken,
  initialQuestion,
  locale,
  onAuthenticatedApiError,
  onQuestionSearched,
}: PrecedentSearchContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [question, setQuestion] = useState(initialQuestion ?? '')
  // The question last searched, so the address echoing it back does not search it again.
  const searchedQuestionRef = useRef<string | undefined>(undefined)
  const controller = usePrecedentSearchController(accessToken, onAuthenticatedApiError)
  const { search } = controller
  const canSearch = Boolean(accessToken)

  // A refreshed session renews `search`; reading it through a ref keeps that from repeating the search.
  const searchRef = useRef(search)
  useEffect(() => {
    searchRef.current = search
  }, [search])

  useEffect(() => {
    const next = initialQuestion?.trim()
    if (!next || !canSearch || searchedQuestionRef.current === next) return undefined
    searchedQuestionRef.current = next
    setQuestion(next)
    searchRef.current(next)
    return () => {
      // The controller aborts its request on unmount, so a remount (React's development check) searches again.
      if (searchedQuestionRef.current === next) searchedQuestionRef.current = undefined
    }
  }, [canSearch, initialQuestion])

  return (
    <PrecedentSearchView
      canSearch={canSearch}
      hasSearchError={controller.hasSearchError}
      isSearching={controller.isSearching}
      locale={locale}
      onQuestionChange={(next) => {
        setQuestion(next)
        if (controller.result || controller.isSearching || controller.hasSearchError) controller.clear()
      }}
      onSearch={() => {
        const trimmed = question.trim()
        searchedQuestionRef.current = trimmed
        search(trimmed)
        if (trimmed) onQuestionSearched?.(trimmed)
      }}
      question={question}
      t={t}
      {...(controller.result ? { result: controller.result } : {})}
    />
  )
}
