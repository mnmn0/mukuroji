import type { UpdateWorkItemAgentCostLimitRequest } from '@mukuroji/contracts'
import { useId } from 'react'
import { createTranslator, type Locale, type MessageKey } from '../../../shared/i18n/i18n'
import type { WorkItemAgentCostLimitDisplay } from '../model/workItemAgentCostLimit'
import type { WorkItemAgentCostLimitSaveFeedback } from '../mutations/useSaveWorkItemAgentCostLimit'
import type { WorkItemAgentCostLimitLoadFailure } from '../queries/useWorkItemAgentCostLimit'

/** Props of the Work Item AI cost limit block. */
export type WorkItemAgentCostLimitBlockProps = {
  /** What to show; undefined while the first read is pending or after it failed. */
  display?: WorkItemAgentCostLimitDisplay
  /**
   * Why the latest read failed, if it did; shown over values read earlier too. A retry action is offered
   * except when the Team or Project is archived, which no retry can read, and the editor or an unsettled
   * save is the way on after the restore. After a refused resend it is offered then too, since the limit
   * must be checked before saving again.
   */
  loadFailure?: WorkItemAgentCostLimitLoadFailure
  /** Display locale. */
  locale: Locale
  /** The Work Item's own limit in USD as the manager typed it. */
  draft: string
  /**
   * Whether an amount typed earlier was dropped because the Work Item was deleted and created again under
   * the same ID. The editor, if there is one, then holds the limit shown.
   */
  draftDiscarded: boolean
  /** Whether the typed amount cannot be saved. */
  invalid: boolean
  /** Whether the typed amount is valid and differs from the saved one. */
  canSave: boolean
  /**
   * The save whose outcome is unknown. While there is one, only confirming or discarding it is offered,
   * whatever the Work Item shows.
   */
  pending?: UpdateWorkItemAgentCostLimitRequest
  /** Whether a save is in flight. */
  isSaving: boolean
  /**
   * Whether {@link display} belongs to another Work Item than the one whose detail is on display, created
   * under the same ID. Whoever would see it is then told so instead, and cannot edit it; a pending save can
   * still be confirmed or discarded.
   */
  workItemReplaced: boolean
  /** Outcome of the latest save; beside a pending save, why it could not be confirmed. */
  feedback?: WorkItemAgentCostLimitSaveFeedback
  /** Replaces the typed amount. */
  onDraftChange: (draft: string) => void
  /** Reads the limit again after a failure. */
  onRetry: () => void
  /** Saves the typed amount as the Work Item's own limit. */
  onSave: () => void
  /** Removes the Work Item's own limit so the Team limit applies. */
  onReset: () => void
  /** Sends the pending save again to learn whether it committed. */
  onConfirmPending: () => void
  /** Forgets the pending save and returns to editing from the state shown. */
  onDiscardPending: () => void
}

/** Message of each save outcome other than the conflicts, whose message depends on what the reload found. */
const feedbackMessageKeys = {
  saved: 'agentSettings.workItemCostLimit.saved',
  'saved-to-replaced': 'agentSettings.workItemCostLimit.savedToReplaced',
  'saved-then-changed': 'agentSettings.workItemCostLimit.savedThenChanged',
  forbidden: 'agentSettings.workItemCostLimit.forbidden',
  'not-found': 'agentSettings.workItemCostLimit.notFound',
  // An archived Team or Project refuses the save until it is restored, which this block never learns
  // of, so the editor stays and the same amount saves once the restore happened, with no reload.
  'scope-archived': 'agentSettings.workItemCostLimit.scopeArchived',
  error: 'agentSettings.workItemCostLimit.saveError',
} as const satisfies Record<Exclude<WorkItemAgentCostLimitSaveFeedback['kind'], 'conflict' | 'resend-conflict' | 'invalid'>, MessageKey>

/**
 * Why a pending save could not be confirmed, for each refusal that does not tell whether it committed. It
 * follows the message that the result is still unknown.
 */
const pendingRefusalMessageKeys: Partial<Record<WorkItemAgentCostLimitSaveFeedback['kind'], MessageKey>> = {
  forbidden: 'agentSettings.workItemCostLimit.pendingForbidden',
  invalid: 'agentSettings.workItemCostLimit.pendingInvalid',
  'not-found': 'agentSettings.workItemCostLimit.pendingNotFound',
  'scope-archived': 'agentSettings.workItemCostLimit.pendingScopeArchived',
}

/**
 * Shows whether agents are stopped on a Work Item by its AI cost limit, the spent cost against the
 * limit for those who may see amounts, and lets a manager set the Work Item's own limit or return to
 * the Team limit. None of it is shown while it belongs to another Work Item than the one on display.
 *
 * @param props - Display state, typed amount, and actions.
 * @returns The block, or nothing when there is nothing to show.
 */
export function WorkItemAgentCostLimitBlock({
  canSave,
  display,
  draft,
  draftDiscarded,
  feedback,
  invalid,
  isSaving,
  loadFailure,
  locale,
  onConfirmPending,
  onDiscardPending,
  onDraftChange,
  onReset,
  onRetry,
  onSave,
  pending,
  workItemReplaced,
}: WorkItemAgentCostLimitBlockProps) {
  const idPrefix = useId()
  const t = createTranslator(locale)
  const usd = new Intl.NumberFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2,
  })

  /**
   * Formats an amount in micro USD as dollars.
   *
   * @param microUsd - Amount in micro USD.
   * @returns Text such as "$12.50".
   */
  const formatUsd = (microUsd: number) => usd.format(microUsd / 1_000_000)

  // Read for another Work Item, it would pass for the state of the one on display.
  const shownState = workItemReplaced ? undefined : display
  const ownLimitMicroUsd = !display || display.kind === 'hidden' ? undefined : display.ownLimitMicroUsd
  const canInput = !pending && display?.kind === 'limit' && display.canManage
  // Without a Team limit an amount would be refused, but removing a waiting own limit still works.
  const canReset = !pending && ownLimitMicroUsd !== undefined && (canInput || display?.kind === 'no-team-limit')
  // A save in flight keeps its held form until it is reported, even when a read finds the other Work Item.
  const withholdsEditing = workItemReplaced && !isSaving
  const showInput = canInput && !withholdsEditing
  const showReset = canReset && !withholdsEditing
  // The typed amount is gone whether or not the Team still sets a limit, without which there is no input.
  const showDraftDiscarded = draftDiscarded && !withholdsEditing && (canInput || (!pending && display?.kind === 'no-team-limit'))
  // The first send of a refused resend may be applied by now, or after the restore, so the limit has to be
  // read again before another save. A later read may name an archive that those made by the save did not.
  const resendRefusedWhileArchived = (feedback?.kind === 'scope-archived' && feedback.afterResendConflict === true)
    || (feedback?.kind === 'resend-conflict' && loadFailure === 'scope-archived' && !workItemReplaced)
  // An archived Team or Project fails every read until it is restored. The editor saves again after the
  // restore without a read, so beside it a retry would only fail; without it, reading again is the way back.
  const waitsForRestore = loadFailure === 'scope-archived' && (showInput || showReset) && !resendRefusedWhileArchived
  // A save the archive cancelled at commit answers like any other conflict. The reload that follows it
  // usually names the archive, but when that reload fails otherwise, only a later read finds it.
  const refusedForArchive = feedback?.kind === 'scope-archived' || (feedback?.kind === 'conflict' && waitsForRestore)
  // The refusal of the save, a pending one too, already tells the manager to wait for the restore.
  const refusalExplainsLoadFailure = refusedForArchive && (waitsForRestore || (pending && loadFailure === 'scope-archived'))
  // Until its outcome is known, a save, or the way to confirm it, is lost with a reload of the page.
  const unsettled = pending !== undefined || isSaving
  const loadError = loadFailure && !refusalExplainsLoadFailure ? (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
      <span>
        {t(waitsForRestore
          ? 'agentSettings.workItemCostLimit.loadScopeArchivedEditor'
          : loadFailure === 'scope-archived'
            ? unsettled
              ? 'agentSettings.workItemCostLimit.loadScopeArchivedUnsettled'
              : 'agentSettings.workItemCostLimit.loadScopeArchived'
            : 'agentSettings.workItemCostLimit.loadError')}
      </span>
      {waitsForRestore || (unsettled && loadFailure === 'scope-archived') ? null : (
        <button className="workbench-button-secondary min-h-[44px] px-3" onClick={onRetry} type="button">
          {t('agentSettings.workItemCostLimit.retry')}
        </button>
      )}
    </div>
  ) : null
  if (!pending && (!display || (display.kind === 'hidden' && !feedback))) return loadError

  const titleId = `${idPrefix}-title`
  const inputId = `${idPrefix}-limit`
  const helpId = `${idPrefix}-help`
  const errorId = `${idPrefix}-error`
  const pendingRefusalKey = feedback && pendingRefusalMessageKeys[feedback.kind]
  const pendingMessage = pending && [
    pending.limitMicroUsd === null
      ? t('agentSettings.workItemCostLimit.pendingRemoval')
      : t('agentSettings.workItemCostLimit.pendingLimit').replace('{limit}', formatUsd(pending.limitMicroUsd)),
    ...(pendingRefusalKey ? [t(pendingRefusalKey)] : []),
  ].join(' ')
  const feedbackMessage = !feedback
    ? undefined
    : pendingMessage ?? (resendRefusedWhileArchived || refusedForArchive
      ? t(resendRefusedWhileArchived ? 'agentSettings.workItemCostLimit.resendScopeArchived' : feedbackMessageKeys['scope-archived'])
      : feedback.kind === 'conflict'
        // Once the ID belongs to another Work Item, there is nothing to check and save again here.
        // Until a read after the refusal succeeds, the values shown may predate it.
        ? t(workItemReplaced
          ? 'agentSettings.workItemCostLimit.conflictReplaced'
          : loadFailure
            ? 'agentSettings.workItemCostLimit.conflictNotReloaded'
            : feedback.setsLimit && display?.kind === 'no-team-limit'
              ? 'agentSettings.workItemCostLimit.teamLimitMissing'
              : 'agentSettings.workItemCostLimit.conflict')
        : feedback.kind === 'resend-conflict'
          // The first send may still commit, so none of these says that nothing was saved.
          ? t(workItemReplaced
            ? 'agentSettings.workItemCostLimit.resendConflictReplaced'
            : loadFailure
              ? 'agentSettings.workItemCostLimit.resendConflictNotReloaded'
              : 'agentSettings.workItemCostLimit.resendConflict')
          : feedback.kind === 'invalid'
            ? t('agentSettings.workItemCostLimit.invalid').replace('{message}', feedback.message)
            : t(feedbackMessageKeys[feedback.kind]))
  const committed = feedback?.kind === 'saved' || feedback?.kind === 'saved-to-replaced' || feedback?.kind === 'saved-then-changed'

  return (
    <section
      aria-labelledby={titleId}
      className="grid min-w-0 gap-2 rounded-md border border-[var(--workbench-border)] px-3 py-2"
      data-testid="work-item-agent-cost-limit"
    >
      <h4 className="workbench-eyebrow text-[var(--workbench-muted)]" id={titleId}>{t('agentSettings.workItemCostLimit.title')}</h4>

      {loadError}

      {shownState?.kind === 'limit' && shownState.limited ? (
        <p
          className="rounded-md border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-3 py-2 text-xs font-semibold leading-5 text-[var(--workbench-warning)]"
          data-testid="work-item-agent-cost-limit-reached"
        >
          {t('agentSettings.workItemCostLimit.limited')}
          {shownState.canManage ? ` ${t('agentSettings.workItemCostLimit.limitedManageHint')}` : null}
        </p>
      ) : null}

      {shownState?.kind === 'limit' && shownState.amounts ? (
        <div className="grid min-w-0 gap-0.5" data-testid="work-item-agent-cost-limit-amounts">
          <p className="text-xs font-semibold text-[var(--workbench-text)]">
            {t(shownState.amounts.spentIsLowerBound ? 'agentSettings.workItemCostLimit.spentAtLeast' : 'agentSettings.workItemCostLimit.spent')
              .replace('{spent}', formatUsd(shownState.amounts.spentMicroUsd))
              .replace('{limit}', formatUsd(shownState.amounts.limitMicroUsd))}
          </p>
          <p className="text-xs font-medium text-[var(--workbench-muted)]">
            {shownState.amounts.source === 'team' || shownState.amounts.teamLimitMicroUsd === undefined
              ? t('agentSettings.workItemCostLimit.sourceTeam')
              : t('agentSettings.workItemCostLimit.sourceWorkItem').replace('{team}', formatUsd(shownState.amounts.teamLimitMicroUsd))}
          </p>
        </div>
      ) : null}

      {shownState?.kind === 'no-team-limit' ? (
        <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]">
          {t('agentSettings.workItemCostLimit.noTeamLimit')}
          {ownLimitMicroUsd === undefined
            ? null
            : ` ${t('agentSettings.workItemCostLimit.ownLimitWaiting').replace('{limit}', formatUsd(ownLimitMicroUsd))}`}
        </p>
      ) : null}

      {workItemReplaced ? (
        <p className="text-xs font-semibold leading-5 text-[var(--workbench-text)]" data-testid="work-item-agent-cost-limit-replaced">
          {t(unsettled
            ? 'agentSettings.workItemCostLimit.workItemReplacedUnsettled'
            : 'agentSettings.workItemCostLimit.workItemReplaced')}
        </p>
      ) : null}

      {showDraftDiscarded ? (
        <p
          className="text-xs font-semibold leading-5 text-[var(--workbench-text)]"
          data-testid="work-item-agent-cost-limit-draft-discarded"
          role="status"
        >
          {t(showInput
            ? 'agentSettings.workItemCostLimit.draftDiscarded'
            : 'agentSettings.workItemCostLimit.draftDiscardedNoTeamLimit')}
        </p>
      ) : null}

      {showInput || showReset ? (
        <form
          className="grid min-w-0 gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (canSave && !isSaving) onSave()
          }}
        >
          {showInput ? (
            <label className="text-xs font-semibold text-[var(--workbench-text)]" htmlFor={inputId}>
              {t('agentSettings.workItemCostLimit.label')}
            </label>
          ) : null}
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {showInput ? (
              <>
                <input
                  aria-describedby={invalid ? `${helpId} ${errorId}` : helpId}
                  aria-invalid={invalid || undefined}
                  className="workbench-input min-h-[44px] w-36 px-3"
                  id={inputId}
                  inputMode="decimal"
                  onChange={(event) => onDraftChange(event.target.value)}
                  placeholder={t('agentSettings.workItemCostLimit.placeholder')}
                  // Held while saving, so the saved amount never replaces a newer, unsaved one.
                  readOnly={isSaving}
                  value={draft}
                />
                <button className="workbench-button-primary min-h-[44px] px-3" disabled={!canSave || isSaving} type="submit">
                  {isSaving ? t('agentSettings.saving') : t('agentSettings.workItemCostLimit.save')}
                </button>
              </>
            ) : null}
            {showReset ? (
              <button className="workbench-button-secondary min-h-[44px] px-3" disabled={isSaving} onClick={onReset} type="button">
                {t('agentSettings.workItemCostLimit.reset')}
              </button>
            ) : null}
          </div>
          {showInput ? (
            <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]" id={helpId}>
              {t('agentSettings.workItemCostLimit.help')}
            </p>
          ) : null}
          {showInput && invalid ? (
            <p className="text-xs font-semibold text-[var(--workbench-danger)]" id={errorId}>
              {t('agentSettings.costLimit.invalid')}
            </p>
          ) : null}
        </form>
      ) : null}

      {pending ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button className="workbench-button-primary min-h-[44px] px-3" disabled={isSaving} onClick={onConfirmPending} type="button">
            {t(isSaving ? 'agentSettings.saving' : 'agentSettings.workItemCostLimit.confirmSave')}
          </button>
          <button className="workbench-button-secondary min-h-[44px] px-3" disabled={isSaving} onClick={onDiscardPending} type="button">
            {t('agentSettings.workItemCostLimit.discardPending')}
          </button>
        </div>
      ) : null}

      {feedback && feedbackMessage ? (
        <p
          className={`text-xs font-semibold ${committed ? 'text-[var(--workbench-success)]' : 'text-[var(--workbench-danger)]'}`}
          role={committed ? 'status' : 'alert'}
        >
          {feedbackMessage}
        </p>
      ) : null}
    </section>
  )
}
