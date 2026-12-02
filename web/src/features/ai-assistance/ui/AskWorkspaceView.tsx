import {
  AI_ASK_MAX_QUESTION_LENGTH,
  type AiAskDraft,
  type AiAssistanceCitation,
  type AiAssistanceGeneration,
  type CreateAiAssistanceFeedbackRequest,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesResponse,
  type WorkspaceAskTimeline,
  type WorkspaceAskTimelineEventKind,
} from '@mukuroji/contracts'
import { useId, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import { ExternalLinkIcon } from '../../../shared/ui/icons'
import { hasValidAiEvidenceReferences } from '../model/aiEvidenceValidation'
import { isReviewableAiAssistanceGeneration } from '../model/aiGenerationValidation'
import type { AiAssistanceControllerError } from '../mutations/useAiAssistanceController'
import { AiAssistanceReview } from './AiAssistanceReview'
import { AiDraftEvidenceMeta } from './AiDraftEvidence'

/** Props of the pure question screen (#829, ADR 0124). */
export type AskWorkspaceViewProps = {
  /** Question being typed. */
  question: string
  /** Updates the question. */
  onQuestionChange: (question: string) => void
  /** Looks for sources; no AI provider is called. */
  onSearch: () => void
  /** Whether the source lookup is running. */
  isSearching?: boolean
  /** Whether the last source lookup failed. */
  hasSearchError?: boolean
  /** Result of the last source lookup. */
  candidates?: WorkspaceAskCandidatesResponse
  /** Whether the session can call the API. */
  canSearch?: boolean
  /** Whether the AI answer is available: the Workspace AI gate for the `ask` task is on. */
  canAnswer?: boolean
  /** Asks the AI to answer from the found sources. */
  onAnswer: () => void
  /** Cancels an answer being generated. */
  onCancelAnswer?: () => void
  /** Current answer generation. */
  generation?: AiAssistanceGeneration
  /** Safe failure classification of the answer. */
  answerError?: AiAssistanceControllerError
  /** Whether the answer is being generated. */
  isAnswering?: boolean
  /** Whether a review decision is being recorded. */
  isDecisionPending?: boolean
  /** Whether feedback is being recorded. */
  isFeedbackPending?: boolean
  /** Feedback already accepted for the answer. */
  feedbackRating?: CreateAiAssistanceFeedbackRequest['rating']
  /** Records whether the answer was useful. */
  onFeedback?: (rating: CreateAiAssistanceFeedbackRequest['rating']) => void | Promise<void>
  /** Records approval or rejection of the answer. */
  onDecide?: (outcome: 'approved' | 'rejected') => Promise<unknown>
  /** Locale of the screen. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Renders the question form, the permission-filtered sources, and the grounded AI answer.
 *
 * @param props - Question state, source lookup result, answer generation, and handlers.
 * @returns The question screen.
 */
export function AskWorkspaceView({
  answerError,
  canSearch = true,
  canAnswer = true,
  candidates,
  feedbackRating,
  generation,
  hasSearchError = false,
  isAnswering = false,
  isDecisionPending = false,
  isFeedbackPending = false,
  isSearching = false,
  locale,
  onAnswer,
  onCancelAnswer,
  onDecide,
  onFeedback,
  onQuestionChange,
  onSearch,
  question,
  t,
}: AskWorkspaceViewProps) {
  const questionId = useId()
  const hintId = useId()
  const candidatesTitleId = useId()
  const trimmed = question.trim()
  const isBusy = isSearching || isAnswering || isDecisionPending || isFeedbackPending
  const answerDraft = getAvailableAskDraft(generation)

  /** Starts the source lookup from an explicit submit. */
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSearch || isBusy || !trimmed) return
    onSearch()
  }

  return (
    <div className="grid max-w-[880px] gap-6" data-testid="workspace-ask">
      <form className="grid gap-2" onSubmit={handleSubmit}>
        <label className="text-app-body font-semibold text-[var(--workbench-text)]" htmlFor={questionId}>
          {t('workspaceAsk.question.label')}
        </label>
        <textarea
          aria-describedby={hintId}
          className="workbench-input min-h-[88px] w-full resize-y px-3 py-2"
          id={questionId}
          maxLength={AI_ASK_MAX_QUESTION_LENGTH}
          onChange={(event) => onQuestionChange(event.target.value)}
          placeholder={t('workspaceAsk.question.placeholder')}
          readOnly={isAnswering || isDecisionPending || isFeedbackPending}
          value={question}
        />
        <p className="text-app-caption text-[var(--workbench-muted)]" id={hintId}>
          {t('workspaceAsk.question.hint')}
        </p>
        <div>
          <button
            className="workbench-button-primary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!canSearch || isBusy || !trimmed}
            type="submit"
          >
            {isSearching ? t('workspaceAsk.searching') : t('workspaceAsk.search')}
          </button>
        </div>
      </form>

      {hasSearchError ? (
        <p className="text-app-body font-semibold text-[var(--workbench-danger)]" role="alert">
          {t('workspaceAsk.error.search')}
        </p>
      ) : null}

      {candidates ? (
        <section aria-labelledby={candidatesTitleId} className="grid gap-3">
          <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--workbench-border)] pb-3">
            <div className="min-w-0">
              <h2 className="text-app-body font-semibold text-[var(--workbench-text)]" id={candidatesTitleId}>
                {t('workspaceAsk.candidates.title')}
              </h2>
              {candidates.workItemKey ? (
                <p className="mt-1 text-app-caption text-[var(--workbench-muted)]">
                  {t('workspaceAsk.candidates.workItemKey').replace('{key}', candidates.workItemKey)}
                </p>
              ) : null}
              {candidates.terms.length > 0 ? (
                <p className="mt-1 text-app-caption text-[var(--workbench-muted)]">
                  {t('workspaceAsk.candidates.terms').replace('{terms}', candidates.terms.join(' / '))}
                </p>
              ) : null}
              {candidates.incomplete && candidates.candidates.length > 0 ? (
                <p className="mt-1 text-app-caption text-[var(--workbench-muted)]" role="note">
                  {t('workspaceAsk.candidates.incomplete')}
                </p>
              ) : null}
            </div>
            {candidates.candidates.length > 0 && !canAnswer ? (
              <p className="max-w-[320px] text-app-caption text-[var(--workbench-muted)]" role="note">
                {t('workspaceAsk.answer.unavailable')}
              </p>
            ) : null}
            {candidates.candidates.length > 0 && canAnswer ? (
              <div className="grid justify-items-end gap-1">
                <button
                  className="workbench-button-primary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={!canSearch || isBusy}
                  onClick={onAnswer}
                  type="button"
                >
                  {isAnswering ? t('workspaceAsk.answering') : t('workspaceAsk.answer')}
                </button>
                <p className="text-[11px] text-[var(--workbench-muted)]">{t('workspaceAsk.answer.cost')}</p>
              </div>
            ) : null}
          </div>
          {candidates.candidates.length === 0 ? (
            // Screen readers hear this through the app's persistent live region
            // (see model/workspaceAskAnnouncement), not from this newly inserted paragraph.
            <p className="text-app-body text-[var(--workbench-muted)]">
              {t(candidates.incomplete ? 'workspaceAsk.candidates.incomplete' : 'workspaceAsk.candidates.empty')}
            </p>
          ) : (
            <ol className="divide-y divide-[var(--workbench-border)]">
              {candidates.candidates.map((candidate) => (
                <AskCandidateRow candidate={candidate} key={candidateKey(candidate)} t={t} />
              ))}
            </ol>
          )}
        </section>
      ) : null}

      {candidates?.timeline && candidates.workItemKey ? (
        <AskTimeline locale={locale} t={t} timeline={candidates.timeline} workItemKey={candidates.workItemKey} />
      ) : null}

      {candidates && candidates.candidates.length > 0 && (generation || isAnswering || answerError) ? (
        <section className="grid gap-3 border-t border-[var(--workbench-border)] pt-4">
          <h2 className="text-app-body font-semibold text-[var(--workbench-text)]">{t('workspaceAsk.answer.title')}</h2>
          {generation && (answerDraft || generation.content.availability === 'withheld') ? (
            <AiAssistanceReview
              adoptLabel={onDecide ? t('ai.review.approve') : undefined}
              errorKind={answerError?.kind}
              feedbackRating={feedbackRating}
              generation={generation}
              isDecisionPending={isDecisionPending}
              isFeedbackPending={isFeedbackPending}
              locale={locale}
              onAdopt={answerDraft && onDecide ? async () => { await onDecide('approved') } : undefined}
              onFeedback={onFeedback}
              onReject={answerDraft && onDecide ? async () => { await onDecide('rejected') } : undefined}
              renderDraft={({ citations, draft }) => draft.kind === 'ask' ? (
                <AskAnswer citations={citations} draft={draft} t={t} />
              ) : null}
              t={t}
            />
          ) : (
            <AiAssistanceReview
              cancelLabel={t('workspaceAsk.answerCancel')}
              errorKind={generation ? 'validation' : answerError?.kind}
              generatingLabel={t('workspaceAsk.answering')}
              isGenerating={isAnswering}
              locale={locale}
              onCancelGeneration={onCancelAnswer}
              renderDraft={() => null}
              t={t}
            />
          )}
        </section>
      ) : null}
    </div>
  )
}

/** Props of one found source. */
type AskCandidateRowProps = {
  /** Source found for the question. */
  candidate: WorkspaceAskCandidate
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Renders one found source with its kind, link, excerpt, and Slack link. */
function AskCandidateRow({ candidate, t }: AskCandidateRowProps) {
  return (
    <li className="grid gap-1 py-3">
      <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">
        {t(sourceLabelKey(candidate.source.type))}
      </p>
      <Link className="inline-flex min-h-[44px] items-center gap-2 font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline" to={candidate.href}>
        <span className="min-w-0 break-words">{candidate.title}</span>
      </Link>
      {candidate.excerpt ? (
        <p className="line-clamp-3 whitespace-pre-wrap text-app-caption text-[var(--workbench-text)]">{candidate.excerpt}</p>
      ) : null}
      {candidate.externalUrl ? (
        <a className="inline-flex min-h-[44px] items-center gap-1 text-app-caption font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline" href={candidate.externalUrl} rel="noreferrer noopener" target="_blank">
          <span>{t(candidate.source.type === 'github-activity' ? 'workspaceAsk.candidates.openGitHub' : 'workspaceAsk.candidates.openSlack')}</span>
          <ExternalLinkIcon className="h-3.5 w-3.5 fill-none stroke-current stroke-2" />
        </a>
      ) : null}
    </li>
  )
}

/** Props of a named Work Item's timeline. */
type AskTimelineProps = {
  /** Timeline returned with the candidates. */
  timeline: WorkspaceAskTimeline
  /** Work Item key the question named. */
  workItemKey: string
  /** Locale used for dates and amounts. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Smallest amount the timeline shows in cents; any smaller cost above zero reads as below it. */
const SMALLEST_SHOWN_USD = 0.01

/**
 * Formats an AI cost in US dollars to the cent, so a cost above zero but under a cent reads as
 * "< $0.01" rather than "$0.00".
 *
 * @param amount - Cost in US dollars.
 * @param usd - Currency format for the viewer's locale.
 * @returns The formatted cost.
 */
function formatCostUsd(amount: number, usd: Intl.NumberFormat): string {
  return amount > 0 && amount < SMALLEST_SHOWN_USD ? `< ${usd.format(SMALLEST_SHOWN_USD)}` : usd.format(amount)
}

/**
 * Renders what happened around a named Work Item, oldest first, with its recorded time and the AI
 * cost of its Agent Runs (ADR 0128). Nothing here goes to the AI.
 */
function AskTimeline({ timeline, workItemKey, locale, t }: AskTimelineProps) {
  const titleId = useId()
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
  const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
  const { effort, agentRuns } = timeline
  return (
    <section aria-labelledby={titleId} className="grid gap-3 border-t border-[var(--workbench-border)] pt-4">
      <h2 className="text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>
        {t('workspaceAsk.timeline.title').replace('{key}', workItemKey)}
      </h2>
      <dl className="grid gap-1 text-app-caption text-[var(--workbench-text)] sm:grid-cols-[auto_1fr] sm:gap-x-4">
        <dt className="font-semibold text-[var(--workbench-muted)]">{t('workspaceAsk.timeline.effort')}</dt>
        <dd>
          {effort
            ? t('workspaceAsk.timeline.effortValue')
              .replace('{duration}', formatMinutes(effort.recordedMinutes, t))
              .replace('{count}', String(effort.entryCount))
              .replace('{since}', date.format(new Date(effort.since)))
            : t('workspaceAsk.timeline.effortHidden')}
        </dd>
        <dt className="font-semibold text-[var(--workbench-muted)]">{t('workspaceAsk.timeline.aiCost')}</dt>
        <dd>
          {t('workspaceAsk.timeline.agentRuns').replace('{count}', String(agentRuns.count))}
          {' '}
          {agentRuns.estimatedCostUsd === undefined
            ? (agentRuns.count > 0 ? t('workspaceAsk.timeline.costUnavailable') : '')
            : formatCostUsd(agentRuns.estimatedCostUsd, usd)}
          {agentRuns.costPartial && agentRuns.estimatedCostUsd !== undefined ? ` ${t('workspaceAsk.timeline.costPartial')}` : ''}
        </dd>
      </dl>
      {timeline.incomplete ? (
        <p className="text-app-caption text-[var(--workbench-muted)]" role="note">{t('workspaceAsk.timeline.incomplete')}</p>
      ) : null}
      <ol className="grid gap-2 border-l border-[var(--workbench-border)] pl-4">
        {timeline.events.map((event, index) => (
          <li className="grid gap-0.5" key={`${event.at}:${event.kind}:${index}`}>
            <p className="text-[11px] text-[var(--workbench-muted)]">
              <time dateTime={event.at}>{dateTime.format(new Date(event.at))}</time>
              {' · '}
              {t(timelineKindKey(event.kind))}
            </p>
            <Link className="inline-flex min-h-[44px] items-center font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline" to={event.href}>
              <span className="min-w-0 break-words">{event.title}</span>
            </Link>
            {event.externalUrl ? (
              <a className="inline-flex min-h-[44px] items-center gap-1 text-app-caption font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline" href={event.externalUrl} rel="noreferrer noopener" target="_blank">
                <span>{t(event.kind === 'github-activity' ? 'workspaceAsk.candidates.openGitHub' : 'workspaceAsk.candidates.openSlack')}</span>
                <ExternalLinkIcon className="h-3.5 w-3.5 fill-none stroke-current stroke-2" />
              </a>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  )
}

/**
 * Formats minutes as hours and minutes.
 *
 * @param minutes - Recorded minutes.
 * @param t - Localized message resolver.
 * @returns Localized duration.
 */
function formatMinutes(minutes: number, t: (key: MessageKey) => string): string {
  return t('workspaceAsk.timeline.duration')
    .replace('{hours}', String(Math.floor(minutes / 60)))
    .replace('{minutes}', String(minutes % 60))
}

/** Returns the message key naming a timeline event kind. */
function timelineKindKey(kind: WorkspaceAskTimelineEventKind): MessageKey {
  switch (kind) {
    case 'work-item-created': return 'workspaceAsk.timeline.kind.work-item-created'
    case 'work-item-updated': return 'workspaceAsk.timeline.kind.work-item-updated'
    case 'github-activity': return 'workspaceAsk.timeline.kind.github-activity'
    case 'slack-message': return 'workspaceAsk.timeline.kind.slack-message'
    case 'agent-run': return 'workspaceAsk.timeline.kind.agent-run'
  }
}

/** Props of the grounded answer. */
type AskAnswerProps = {
  /** Permission-safe citations of the answer. */
  citations: readonly AiAssistanceCitation[]
  /** Validated answer draft. */
  draft: AiAskDraft
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Renders each cited answer statement, or the not-found message. */
function AskAnswer({ citations, draft, t }: AskAnswerProps) {
  if (!draft.found) {
    return <p className="text-app-body font-semibold text-[var(--workbench-text)]" role="status">{t('workspaceAsk.answer.notFound')}</p>
  }
  if (!hasValidAiEvidenceReferences(citations, draft.answer.map((item) => item.citationIds))) {
    return (
      <p className="text-app-body font-semibold text-[var(--workbench-danger)]" role="alert">
        {t('ai.error.validation')}
      </p>
    )
  }
  return (
    <ol className="grid gap-3" data-testid="workspace-ask-answer">
      {draft.answer.map((item) => (
        <li key={item.id}>
          <p className="whitespace-pre-wrap text-app-body leading-6 text-[var(--workbench-text)]">{item.text}</p>
          <AiDraftEvidenceMeta citationIds={item.citationIds} citations={citations} confidence={item.confidence} t={t} />
        </li>
      ))}
    </ol>
  )
}

/** Returns the available, validated answer draft of a generation. */
function getAvailableAskDraft(generation: AiAssistanceGeneration | undefined): AiAskDraft | undefined {
  if (
    !isReviewableAiAssistanceGeneration(generation, 'ask') ||
    generation.content.availability !== 'available' ||
    generation.content.draft.kind !== 'ask'
  ) return undefined
  return generation.content.draft
}

/** Returns the message key naming a source kind. */
function sourceLabelKey(type: WorkspaceAskCandidate['source']['type']): MessageKey {
  switch (type) {
    case 'work-item': return 'workspaceAsk.source.work-item'
    case 'work-item-comment': return 'workspaceAsk.source.work-item-comment'
    case 'document': return 'workspaceAsk.source.document'
    case 'slack-message': return 'workspaceAsk.source.slack-message'
    case 'github-activity': return 'workspaceAsk.source.github-activity'
  }
}

/** Returns a stable list key of a candidate. */
function candidateKey(candidate: WorkspaceAskCandidate): string {
  const { source } = candidate
  switch (source.type) {
    case 'work-item': return `work-item:${source.teamId}:${source.workItemId}`
    case 'work-item-comment': return `comment:${source.teamId}:${source.workItemId}:${source.commentId}`
    case 'document': return `document:${source.documentId}`
    case 'slack-message': return `slack:${source.channelId}:${source.ts}`
    case 'github-activity': return `github:${source.repositoryId}:${source.itemType}:${source.itemId}`
  }
}
