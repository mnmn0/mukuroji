import type {
  AiAssistanceCitation,
  AiRequestSubmissionSource,
  AiTriageDraft,
  AiTriageEntrySource,
  CreateAiAssistanceFeedbackRequest,
} from '@mukuroji/contracts'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import { isReviewableAiAssistanceGeneration } from '../model/aiGenerationValidation'
import {
  useAiAssistanceController,
  type AiAssistanceController,
} from '../mutations/useAiAssistanceController'
import { createTriageSourceKey } from '../model/triageSourceKey'
import { AiAssistanceReview } from './AiAssistanceReview'
import { AiDraftEvidenceMeta } from './AiDraftEvidence'

/** Props for an explicit evidence-first triage draft workflow. */
export type AiTriageDraftComposerProps = {
  /** Already-visible intake title used by the session activity board. */
  readonly activityLabel?: string
  /** Bearer token for the active Workspace member. */
  readonly accessToken?: string
  /** Reports authenticated API failures to the owning route session guard. */
  readonly onAuthenticatedApiError?: (error: unknown) => void
  /** Reports generation, decision, and feedback requests to the owning source surface. */
  readonly onOperationPendingChange?: (pending: boolean) => void
  /** Workflow-specific label for copying the reviewed proposal into a form. */
  readonly adoptLabel: string
  /** Optional controller override used by isolated stories and interaction tests. */
  readonly controller?: AiAssistanceController
  /** Locale sent to Bedrock and used for visible generation metadata. */
  readonly locale: Locale
  /** Copies a reviewed draft into local form state without mutating a domain resource. */
  readonly onAdoptDraft: (draft: AiTriageDraft, replacementConfirmed?: boolean) => void | Promise<void>
  /** Returns whether the owning domain can safely accept this particular draft. */
  readonly canAdoptDraft?: (draft: AiTriageDraft) => boolean
  /** Whether an owning domain mutation is in flight and all AI actions must be frozen. */
  readonly isMutationPending?: boolean
  /** Returns whether this draft would replace a local manual edit. */
  readonly shouldConfirmAdoption?: (draft: AiTriageDraft) => boolean
  /** Permission-scoped source reference and optimistic revision. */
  readonly source: AiTriageEntrySource | AiRequestSubmissionSource
  /** Localized message resolver. */
  readonly t: (key: MessageKey) => string
}

/**
 * Connects one explicit triage generation to the shared review and decision workflow.
 *
 * @param props - Authentication, source revision, labels, and local form adoption callback.
 * @returns A flat proposal rail that never invokes a domain mutation.
 */
export function AiTriageDraftComposer({
  accessToken,
  activityLabel,
  adoptLabel,
  canAdoptDraft: isDraftAdoptable,
  controller,
  isMutationPending = false,
  locale,
  onAuthenticatedApiError,
  onAdoptDraft,
  onOperationPendingChange,
  shouldConfirmAdoption,
  source,
  t,
}: AiTriageDraftComposerProps) {
  const liveController = useAiAssistanceController({ accessToken, activityLabel, onAuthenticatedApiError })
  const activeController = controller ?? liveController
  const [generatedForSourceKey, setGeneratedForSourceKey] = useState<string>()
  const [isStale, setIsStale] = useState(false)
  const [confirmationGenerationId, setConfirmationGenerationId] = useState<string>()
  const confirmationRef = useRef<HTMLDivElement>(null)
  const sourceKey = createTriageSourceKey(source)
  const sourceKeyRef = useRef(sourceKey)
  const mutationPendingRef = useRef(isMutationPending)
  useLayoutEffect(() => {
    sourceKeyRef.current = sourceKey
  }, [sourceKey])
  useLayoutEffect(() => {
    mutationPendingRef.current = isMutationPending
  }, [isMutationPending])
  const canGenerate = Boolean(accessToken || controller)
  const availableDraft = getAvailableTriageDraft(activeController.generation)
  const hasCurrentGeneration = generatedForSourceKey === sourceKey
  const canAdoptDraft = hasCurrentGeneration && availableDraft !== undefined &&
    hasSupportedTriageAdoption(availableDraft, source.type) &&
    (isDraftAdoptable?.(availableDraft) ?? true)
  const isSourceStale = generatedForSourceKey !== undefined &&
    generatedForSourceKey !== sourceKey
  const hasInvalidDraft = !isSourceStale &&
    activeController.generation?.content.availability === 'available' &&
    !availableDraft
  const isOperationPending = activeController.isGenerating ||
    activeController.isDecisionPending ||
    activeController.isFeedbackPending ||
    isMutationPending
  const isAdoptionConfirmationVisible = confirmationGenerationId !== undefined &&
    confirmationGenerationId === activeController.generation?.id &&
    !isSourceStale

  /** Generates only after the operator activates the explicit button. */
  const generateDraft = async () => {
    if (!canGenerate || isOperationPending) return
    const requestedSourceKey = sourceKey
    setIsStale(false)
    onOperationPendingChange?.(true)
    try {
      const generation = await activeController.generate({ locale, source, task: 'triage' })
      if (generation && !mutationPendingRef.current) {
        setGeneratedForSourceKey(requestedSourceKey)
      }
    } finally {
      onOperationPendingChange?.(false)
    }
  }

  useEffect(() => {
    if (isAdoptionConfirmationVisible) confirmationRef.current?.focus()
  }, [isAdoptionConfirmationVisible])

  /** Records approval before copying the currently authorized draft into local form state. */
  const approveAndAdopt = async (replacementConfirmed = false) => {
    const requestedSourceKey = sourceKey
    if (isOperationPending || mutationPendingRef.current) return
    if (generatedForSourceKey !== requestedSourceKey) {
      setIsStale(true)
      return
    }
    const reviewedGeneration = await handleDecision('approved')
    if (sourceKeyRef.current !== requestedSourceKey) {
      setIsStale(true)
      return
    }
    if (mutationPendingRef.current) return
    const reviewedDraft = getAvailableTriageDraft(reviewedGeneration)
    if (
      reviewedGeneration?.decision?.outcome !== 'approved' ||
      !reviewedDraft ||
      !(isDraftAdoptable?.(reviewedDraft) ?? true)
    ) return
    // The operator may edit the target form while the decision request is in
    // flight. Re-read the parent's dirty state before adopting so a late edit
    // cannot be overwritten by the continuation's stale callback closure.
    if (!replacementConfirmed && shouldConfirmAdoption?.(reviewedDraft)) {
      setConfirmationGenerationId(reviewedGeneration.id)
      return
    }
    setConfirmationGenerationId(undefined)
    await onAdoptDraft(reviewedDraft, replacementConfirmed)
  }

  /** Records an AI decision while fencing source changes in the owning surface. */
  const handleDecision = async (outcome: 'approved' | 'rejected') => {
    onOperationPendingChange?.(true)
    try {
      return await activeController.decide(outcome)
    } finally {
      onOperationPendingChange?.(false)
    }
  }

  /** Sends feedback while fencing source changes in the owning surface. */
  const handleFeedback = async (rating: CreateAiAssistanceFeedbackRequest['rating']) => {
    onOperationPendingChange?.(true)
    try {
      await activeController.sendFeedback(rating)
    } finally {
      onOperationPendingChange?.(false)
    }
  }

  /** Opens replacement confirmation before recording an approval decision. */
  const adoptDraft = () => {
    if (isOperationPending || !availableDraft || !canAdoptDraft) return
    if (shouldConfirmAdoption?.(availableDraft) && activeController.generation?.id !== undefined) {
      setConfirmationGenerationId(activeController.generation.id)
      return
    }
    void approveAndAdopt()
  }

  return (
    <section className="grid gap-4" data-testid="ai-triage-composer">
      <div className="flex flex-wrap items-center justify-between gap-3 border-y border-[var(--workbench-border)] py-3">
        <div>
          <h3 className="text-sm font-semibold text-[var(--workbench-text)]">
            {t('ai.triage.title')}
          </h3>
          <p className="mt-1 text-xs font-medium text-[var(--workbench-muted)]">
            {t('ai.triage.description')}
          </p>
        </div>
        <button
          className="workbench-button-secondary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!canGenerate || isOperationPending}
          onClick={() => void generateDraft()}
          type="button"
        >
          {activeController.isGenerating ? t('ai.triage.generating') : t('ai.triage.generate')}
        </button>
      </div>

      {hasInvalidDraft ? (
        <AiAssistanceReview
          errorKind="validation"
          locale={locale}
          renderDraft={() => null}
          t={t}
        />
      ) : (
        <AiAssistanceReview
          adoptLabel={adoptLabel}
          errorKind={isStale || isSourceStale ? 'conflict' : activeController.error?.kind}
          feedbackRating={activeController.feedbackRating}
          generation={isSourceStale ? undefined : activeController.generation}
          isDecisionPending={activeController.isDecisionPending}
          isFeedbackPending={activeController.isFeedbackPending}
          isGenerating={activeController.isGenerating}
          generatingLabel={t('ai.triage.generating')}
          locale={locale}
          cancelLabel={t('ai.triage.cancel')}
          onAdopt={canAdoptDraft && !isSourceStale && !isMutationPending ? adoptDraft : undefined}
          onCancelGeneration={isMutationPending ? undefined : activeController.cancelGeneration}
          onFeedback={isMutationPending ? undefined : (rating: CreateAiAssistanceFeedbackRequest['rating']) =>
            handleFeedback(rating)}
          onReject={availableDraft && !isSourceStale && !isMutationPending ? async () => {
            await handleDecision('rejected')
          } : undefined}
          renderDraft={({ citations, draft }) => draft.kind === 'triage'
            ? <AiTriageDraftFields citations={citations} draft={draft} t={t} />
            : null}
          t={t}
        />
      )}
      {isAdoptionConfirmationVisible ? (
        <div
          className="border-l-2 border-amber-500 bg-amber-50 px-4 py-3 text-fg-amber-950 outline-none focus-visible:ring-2 focus-visible:ring-amber-600"
          ref={confirmationRef}
          role="alert"
          tabIndex={-1}
        >
          <p className="text-sm font-semibold">{t('ai.triage.replaceDraftTitle')}</p>
          <p className="mt-1 text-xs font-medium leading-5">
            {t('ai.triage.replaceDraftDescription')}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              className="workbench-button-secondary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={isOperationPending}
              onClick={() => setConfirmationGenerationId(undefined)}
              type="button"
            >
              {t('ai.triage.keepManualDraft')}
            </button>
            <button
              className="workbench-button-primary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={isOperationPending}
              onClick={() => void approveAndAdopt(true)}
              type="button"
            >
              {t('ai.triage.replaceManualDraft')}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  )
}

/** Props for the permission-safe triage proposal field list. */
export type AiTriageDraftFieldsProps = {
  /** Permission-safe citations supplied by the shared review boundary. */
  readonly citations: readonly AiAssistanceCitation[]
  /** Structured triage proposal returned from the authorized server workflow. */
  readonly draft: AiTriageDraft
  /** Localized message resolver. */
  readonly t: (key: MessageKey) => string
}

/**
 * Renders all proposed triage fields with their rationale and confidence.
 *
 * @param props - Validated triage draft and localized labels.
 * @returns A flat definition list suitable for Request and Team triage surfaces.
 */
export function AiTriageDraftFields({ citations, draft, t }: AiTriageDraftFieldsProps) {
  const fields = [
    draft.title ? { key: 'title', label: t('ai.triage.field.title'), suggestion: draft.title } : undefined,
    draft.description ? { key: 'description', label: t('ai.triage.field.description'), suggestion: draft.description } : undefined,
    draft.priority ? { key: 'priority', label: t('ai.triage.field.priority'), suggestion: draft.priority } : undefined,
    draft.assigneeUserId ? { key: 'assignee', label: t('ai.triage.field.assignee'), suggestion: draft.assigneeUserId } : undefined,
    draft.teamId ? { key: 'team', label: t('ai.triage.field.team'), suggestion: draft.teamId } : undefined,
    draft.projectId ? { key: 'project', label: t('ai.triage.field.project'), suggestion: draft.projectId } : undefined,
    ...draft.customFields.map((suggestion) => ({
      key: `custom-field:${suggestion.fieldId}`,
      label: t('ai.triage.field.customField').replace('{fieldId}', suggestion.fieldId),
      suggestion,
    })),
    ...(draft.acceptanceCriteria ?? []).map((suggestion, index) => ({
      key: `acceptance-criterion:${index + 1}`,
      label: t('ai.triage.field.acceptanceCriterion').replace('{number}', String(index + 1)),
      suggestion,
    })),
  ].filter(isDefined)

  if (fields.length === 0) {
    return <p className="text-sm font-medium text-[var(--workbench-muted)]">{t('ai.triage.empty')}</p>
  }

  return (
    <dl className="divide-y divide-[var(--workbench-border)] border-y border-[var(--workbench-border)]">
      {fields.map((field) => (
        <div className="grid gap-2 py-3 first:pt-0 last:pb-0" key={field.key}>
          <dt className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">
            {field.label}
          </dt>
          <dd className="whitespace-pre-wrap break-words text-sm font-semibold text-[var(--workbench-text)]">
            {formatSuggestedValue(field.suggestion.value, t('ai.triage.field.notSet'))}
          </dd>
          <dd className="flex flex-wrap items-start justify-between gap-2 text-xs font-medium text-[var(--workbench-muted)]">
            <span className="min-w-0 flex-1">{field.suggestion.reason}</span>
          </dd>
          <AiDraftEvidenceMeta
            citations={citations}
            citationIds={field.suggestion.citationIds}
            confidence={field.suggestion.confidence}
            t={t}
          />
        </div>
      ))}
    </dl>
  )
}

/** Returns a triage draft only when the complete generation has the expected task and shape. */
function getAvailableTriageDraft(
  generation: AiAssistanceController['generation'],
): AiTriageDraft | undefined {
  if (
    !isReviewableAiAssistanceGeneration(generation, 'triage') ||
    generation.content.availability !== 'available' ||
    generation.content.draft.kind !== 'triage'
  ) return undefined
  return generation.content.draft
}

/**
 * Returns whether a triage draft contains a field supported by the current
 * local adoption target.
 *
 * Request conversion accepts title, description, and supported routing fields,
 * while Team triage action forms accept owner and Project routing fields and
 * acceptance criteria for the 起票 form.
 * Unsupported-only drafts remain reviewable but cannot open an unrelated form.
 *
 * @param draft - Validated triage draft under review.
 * @param sourceType - Local adoption target represented by the source.
 * @returns Whether at least one value can be copied into that target.
 */
function hasSupportedTriageAdoption(
  draft: AiTriageDraft,
  sourceType: AiTriageDraftComposerProps['source']['type'],
): boolean {
  if (sourceType === 'request-submission') {
    return draft.title !== undefined ||
      draft.description !== undefined ||
      draft.priority !== undefined ||
      draft.assigneeUserId !== undefined ||
      draft.teamId !== undefined ||
      draft.projectId !== undefined
  }
  return draft.assigneeUserId !== undefined ||
    draft.projectId !== undefined ||
    (draft.acceptanceCriteria?.length ?? 0) > 0
}

/**
 * Formats a supported custom-field or scalar suggestion for plain-text display.
 *
 * Arrays are joined with a comma separator, while null values use the supplied
 * localized empty-value label; no markup is generated from the value.
 *
 * @param value - Validated scalar or string-array suggestion value.
 * @param emptyValueLabel - Localized text used when the suggestion is null.
 * @returns The normalized plain-text representation shown in the review UI.
 */
function formatSuggestedValue(
  value: string | number | boolean | readonly string[] | null,
  emptyValueLabel: string,
): string {
  if (value === null) return emptyValueLabel
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}

/** Removes absent optional field descriptors with a reusable type guard. */
function isDefined<Value>(value: Value | undefined): value is Value {
  return value !== undefined
}
