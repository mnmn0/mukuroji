import { useMemo } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import { usePrecedentSearch } from '../queries/usePrecedentSearch'
import { PrecedentSearchView } from './PrecedentSearchView'

/** Inputs of the precedent search container. */
export type PrecedentSearchContainerProps = {
  /** Access token of the signed-in member, or `undefined` before sign-in. */
  accessToken: string | undefined
  /** Locale of the screen. */
  locale: Locale
  /** Reports authentication failures to the Workspace session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Question in the address, which is searched. */
  question?: string
  /** Puts a newly submitted question in the address, which searches it. */
  onSearch: (question: string) => void
  /** What the question box shows, sent or not; the search screen owns it so its tabs can carry it. */
  draft: string
  /** Reports each edit of the question box. */
  onDraftChange: (draft: string) => void
}

/**
 * Connects the precedent search screen to its search.
 *
 * @param props - Session, locale, address question, and handlers.
 * @returns The precedent search screen.
 */
export function PrecedentSearchContainer({
  accessToken,
  locale,
  onAuthenticatedApiError,
  draft,
  onDraftChange,
  onSearch,
  question,
}: PrecedentSearchContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const asked = question?.trim() ?? ''
  const search = usePrecedentSearch(accessToken, asked, onAuthenticatedApiError)
  // A result belongs to the question it was searched for; once the draft differs, it is not shown.
  const isDraftAsked = draft.trim() === asked
  // A failed search never leaves earlier precedents on screen.
  const result = isDraftAsked && search.error === undefined ? search.data : undefined

  return (
    <PrecedentSearchView
      canSearch={Boolean(accessToken)}
      hasSearchError={isDraftAsked && search.error !== undefined}
      isSearching={isDraftAsked && search.isValidating}
      locale={locale}
      onQuestionChange={(next) => {
        onDraftChange(next)
      }}
      onSearch={() => {
        const next = draft.trim()
        if (!next) return
        // Drops the earlier precedents first, so a failed repeat search cannot leave them on screen.
        if (next === asked) void search.mutate(undefined)
        else onSearch(next)
      }}
      question={draft}
      t={t}
      {...(result ? { result } : {})}
    />
  )
}
