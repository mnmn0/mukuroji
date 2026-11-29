import { useMemo, useState } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import { useWorkspaceAskController } from '../mutations/useWorkspaceAskController'
import { AskWorkspaceView } from './AskWorkspaceView'

/** Inputs of the question screen container. */
export type AskWorkspaceContainerProps = {
  /** Access token of the signed-in member, or `undefined` before sign-in. */
  accessToken: string | undefined
  /** Locale of the screen. */
  locale: Locale
  /** Reports authentication failures to the Workspace session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
}

/**
 * Connects the question screen to the question controller.
 *
 * The AI is called only when the member presses the answer button and at least one source was
 * found, so a question without sources costs nothing.
 *
 * @param props - Session, locale, and the authentication failure handler.
 * @returns The question screen.
 */
export function AskWorkspaceContainer({ accessToken, locale, onAuthenticatedApiError }: AskWorkspaceContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [question, setQuestion] = useState('')
  const controller = useWorkspaceAskController({
    accessToken,
    activityLabel: t('workspaceAsk.title'),
    locale,
    onAuthenticatedApiError,
  })
  const { ai } = controller

  return (
    <AskWorkspaceView
      answerError={ai.error}
      canSearch={Boolean(accessToken)}
      feedbackRating={ai.feedbackRating}
      hasSearchError={controller.hasSearchError}
      isAnswering={ai.isGenerating}
      isDecisionPending={ai.isDecisionPending}
      isFeedbackPending={ai.isFeedbackPending}
      isSearching={controller.isSearching}
      locale={locale}
      onAnswer={controller.answer}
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
