import { useEffect, useMemo, useState } from 'react'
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
export function AskWorkspaceContainer({ accessToken, answerEnabled, locale, onAuthenticatedApiError }: AskWorkspaceContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [question, setQuestion] = useState('')
  const controller = useWorkspaceAskController({
    accessToken,
    activityLabel: t('workspaceAsk.title'),
    locale,
    onAuthenticatedApiError,
  })
  const { ai, candidates } = controller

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
      canSearch={Boolean(accessToken)}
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
      onSearch={() => controller.search(question)}
      question={question}
      t={t}
      {...(controller.candidates ? { candidates: controller.candidates } : {})}
      {...(ai.generation ? { generation: ai.generation } : {})}
    />
  )
}
