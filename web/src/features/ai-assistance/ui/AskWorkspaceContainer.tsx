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
  /**
   * Question in the address, whose sources are looked up. The route keys this container by it,
   * so another question starts with a fresh draft, lookup, and answer.
   */
  question?: string
  /** Puts a newly submitted question in the address, which looks it up. */
  onAsk: (question: string) => void
  /** Reports each edit of the question, so the search tabs can carry an unsent question. */
  onDraftChange?: (draft: string) => void
}

/**
 * Connects the question screen to the question controller.
 *
 * The AI is called only when the member presses the answer button and at least one source was
 * found, so a question without sources costs nothing. The answer also follows the Workspace AI
 * gate for the `ask` task (build switch, policy, and the member's preference).
 *
 * @param props - Session, locale, AI gate, question, and handlers.
 * @returns The question screen.
 */
export function AskWorkspaceContainer({
  accessToken,
  answerEnabled,
  locale,
  onAsk,
  onAuthenticatedApiError,
  onDraftChange,
  question,
}: AskWorkspaceContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const asked = question?.trim() ?? ''
  const [draft, setDraft] = useState(asked)
  // A lookup still in flight when the member leaves finishes anyway; its result is not announced
  // over the screen they moved to.
  const isMountedRef = useRef(false)
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])
  const controller = useWorkspaceAskController({
    accessToken,
    activityLabel: t('workspaceAsk.title'),
    locale,
    onAuthenticatedApiError,
    // Announced from each finished lookup, so a repeated search with the same result is announced
    // again through the live region that already exists, rather than from text inserted with the list.
    onLookupCompleted: (found) => {
      if (!isMountedRef.current) return
      const message = workspaceAskSearchAnnouncement(found, t)
      if (message) announce(message, 'polite', Date.now(), {})
    },
    question: asked,
  })
  const { ai, candidates } = controller
  // A lookup or answer belongs to the question it was made for; once the draft differs, neither is shown.
  const isDraftAsked = draft.trim() === asked

  return (
    <AskWorkspaceView
      answerError={ai.error}
      canAnswer={answerEnabled}
      canSearch={Boolean(accessToken)}
      feedbackRating={ai.feedbackRating}
      hasSearchError={isDraftAsked && controller.hasSearchError}
      isAnswering={ai.isGenerating}
      isDecisionPending={ai.isDecisionPending}
      isFeedbackPending={ai.isFeedbackPending}
      isSearching={isDraftAsked && controller.isSearching}
      locale={locale}
      onAnswer={() => {
        // The button is hidden while the gate is off; this guard keeps a stale click from calling the AI.
        if (answerEnabled) controller.answer()
      }}
      onCancelAnswer={ai.cancelGeneration}
      onDecide={ai.decide}
      onFeedback={ai.sendFeedback}
      onQuestionChange={(next) => {
        setDraft(next)
        onDraftChange?.(next)
        if (ai.generation || ai.isGenerating) ai.reset()
      }}
      onSearch={() => {
        const next = draft.trim()
        if (!next) return
        if (next === asked) controller.retry()
        else onAsk(next)
      }}
      question={draft}
      t={t}
      {...(isDraftAsked && candidates ? { candidates } : {})}
      {...(isDraftAsked && ai.generation ? { generation: ai.generation } : {})}
    />
  )
}
