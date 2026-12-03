import { useEffect, useMemo, useRef, useState } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import { announce } from '../../../shared/lib/liveAnnouncements'
import { useWorkspaceAskController } from '../mutations/useWorkspaceAskController'
import { workspaceAskSearchAnnouncement } from '../model/workspaceAskAnnouncement'
import { AskWorkspaceView } from './AskWorkspaceView'

/** Inputs of the question screen container. */
export type AskWorkspaceContainerProps = {
  /** Access token of the signed-in member, or `undefined` before sign-in. */
  accessToken: string | undefined
  /** Locale of the screen. */
  locale: Locale
  /** Whether the Workspace AI gate allows the `ask` task; the source lookup works either way. */
  answerEnabled: boolean
  /** Reports authentication failures to the Workspace session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Question from the address, such as one typed in the search menu; it is looked up once on arrival. */
  initialQuestion?: string
  /** Reports each question the member looks up, so the address can keep it. */
  onQuestionSearched?: (question: string) => void
}

/**
 * Connects the question screen to the question controller.
 *
 * The AI is called only when the member presses the answer button and at least one source was
 * found, so a question without sources costs nothing. The answer also follows the Workspace AI
 * gate for the `ask` task (build switch, policy, and the member's preference).
 *
 * @param props - Session, locale, AI gate, and the authentication failure handler.
 * @returns The question screen.
 */
export function AskWorkspaceContainer({
  accessToken,
  answerEnabled,
  initialQuestion,
  locale,
  onAuthenticatedApiError,
  onQuestionSearched,
}: AskWorkspaceContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [question, setQuestion] = useState(initialQuestion ?? '')
  // The question last looked up, so the address echoing it back does not start the same lookup again.
  const searchedQuestionRef = useRef<string | undefined>(undefined)
  const controller = useWorkspaceAskController({
    accessToken,
    activityLabel: t('workspaceAsk.title'),
    locale,
    onAuthenticatedApiError,
  })
  const { ai, candidates, search } = controller
  const canSearch = Boolean(accessToken)

  // A refreshed session renews `search`; reading it through a ref keeps that from repeating the lookup.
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
      // The controller aborts its lookup on unmount, so a remount (React's development check) looks it up again.
      if (searchedQuestionRef.current === next) searchedQuestionRef.current = undefined
    }
  }, [canSearch, initialQuestion])

  // Each lookup result is a new object, so a repeated empty or stopped search is announced again
  // through the live region that already exists, rather than from text inserted with the list.
  useEffect(() => {
    if (!candidates) return
    const message = workspaceAskSearchAnnouncement(candidates, t)
    if (message) announce(message, 'polite', Date.now(), candidates)
  }, [candidates, t])

  return (
    <AskWorkspaceView
      answerError={ai.error}
      canAnswer={answerEnabled}
      canSearch={canSearch}
      feedbackRating={ai.feedbackRating}
      hasSearchError={controller.hasSearchError}
      isAnswering={ai.isGenerating}
      isDecisionPending={ai.isDecisionPending}
      isFeedbackPending={ai.isFeedbackPending}
      isSearching={controller.isSearching}
      locale={locale}
      onAnswer={() => {
        // The button is hidden while the gate is off; this guard keeps a stale click from calling the AI.
        if (answerEnabled) controller.answer()
      }}
      onCancelAnswer={ai.cancelGeneration}
      onDecide={ai.decide}
      onFeedback={ai.sendFeedback}
      onQuestionChange={(next) => {
        setQuestion(next)
        // A lookup or answer belongs to the question it was made for; editing it drops both.
        if (controller.candidates || controller.isSearching || controller.hasSearchError) controller.clear()
      }}
      onSearch={() => {
        const trimmed = question.trim()
        searchedQuestionRef.current = trimmed
        search(trimmed)
        if (trimmed) onQuestionSearched?.(trimmed)
      }}
      question={question}
      t={t}
      {...(controller.candidates ? { candidates: controller.candidates } : {})}
      {...(ai.generation ? { generation: ai.generation } : {})}
    />
  )
}
