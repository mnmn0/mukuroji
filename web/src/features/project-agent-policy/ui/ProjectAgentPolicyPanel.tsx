import type { ProjectAgentPolicyResponse } from '@mukuroji/contracts'
import { useId } from 'react'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import {
  listProjectAgentRuntimeOptions,
  toggleProjectAgentRuntime,
  type ProjectAgentActivityRow,
  type ProjectAgentPolicyDraft,
} from '../model/projectAgentPolicyForm'
import type { ProjectAgentPolicySaveFeedback } from '../mutations/useSaveProjectAgentPolicy'

/** Load state of the Project's recent Agent Runs. */
export type ProjectAgentActivityState = 'loading' | 'error' | 'ready' | 'hidden'

/** Props of the pure Project agent policy panel. */
export type ProjectAgentPolicyPanelProps = {
  /** Locale used to format numbers and times. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Whether the policy is being read for the first time. */
  isLoading: boolean
  /** Whether reading the policy failed. */
  hasLoadError: boolean
  /** Policy as last read from the server. */
  policy?: ProjectAgentPolicyResponse
  /** Form values; present once the policy is loaded. */
  draft?: ProjectAgentPolicyDraft
  /** Whether the operator may only review the policy. */
  readOnly: boolean
  /** Whether the draft differs from the loaded policy. */
  isDirty: boolean
  /** Whether a save is in flight. */
  isSaving: boolean
  /** Whether the policy changed on the server after the draft was started. */
  hasRevisionConflict: boolean
  /** Outcome of the latest save. */
  feedback?: ProjectAgentPolicySaveFeedback
  /** Load state of the Project's recent Agent Runs. */
  activityState: ProjectAgentActivityState
  /** Runtimes that recently finished a run on the Project, newest finish first. */
  activityRows: readonly ProjectAgentActivityRow[]
  /** Days of finished runs the activity covers. */
  activityDays: number
  /** Whether the history read stopped at its bounds, so the activity may miss runs. */
  activityPartial: boolean
  /** Replaces the form values. */
  onDraftChange: (draft: ProjectAgentPolicyDraft) => void
  /** Saves the form values. */
  onSave: () => void
  /** Discards the form values and reads the latest policy. */
  onReload: () => void
  /** Reads the policy again after a failure. */
  onRetry: () => void
  /** Reads the recent Agent Runs again after a failure, leaving the policy form as it is. */
  onRetryActivity: () => void
}

/**
 * Renders the Project's agent runtime policy: which runtimes may run, and which agents recently did.
 *
 * @param props - Loaded policy, form values, state, activity, and actions.
 * @returns The policy panel.
 */
export function ProjectAgentPolicyPanel({
  activityDays,
  activityPartial,
  activityRows,
  activityState,
  draft,
  feedback,
  hasLoadError,
  hasRevisionConflict,
  isDirty,
  isLoading,
  isSaving,
  locale,
  onDraftChange,
  onReload,
  onRetry,
  onRetryActivity,
  onSave,
  policy,
  readOnly,
  t,
}: ProjectAgentPolicyPanelProps) {
  const idPrefix = useId()
  const numberFormat = new Intl.NumberFormat(locale)
  const dateTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const disabled = readOnly || isSaving
  const runtimesHelpId = `${idPrefix}-runtimes-help`

  /**
   * Fills `{name}` placeholders of a message.
   *
   * @param key - Message key.
   * @param values - Placeholder values.
   * @returns The localized message.
   */
  const format = (key: MessageKey, values: Readonly<Record<string, string | number>>) =>
    Object.entries(values).reduce(
      (message, [name, value]) => message.replaceAll(`{${name}}`, typeof value === 'number' ? numberFormat.format(value) : value),
      t(key),
    )

  if (isLoading && !policy) {
    return (
      <section className="grid gap-5" data-testid="project-agent-policy-panel">
        <div className="workbench-panel grid min-h-32 place-items-center p-6" role="status">
          <p className="text-sm font-semibold text-[var(--workbench-muted)]">{t('projectAgentPolicy.loading')}</p>
        </div>
      </section>
    )
  }

  if (!policy || !draft) {
    return (
      <section className="grid gap-5" data-testid="project-agent-policy-panel">
        <div className="workbench-panel grid justify-items-start gap-3 p-6">
          <p className="text-sm font-semibold text-[var(--workbench-danger)]" role="alert">
            {t('projectAgentPolicy.loadError')}
          </p>
          <button className="workbench-button-secondary min-h-[44px] px-4" onClick={onRetry} type="button">
            {t('projectAgentPolicy.retry')}
          </button>
        </div>
      </section>
    )
  }

  const runtimeOptions = listProjectAgentRuntimeOptions(draft)

  return (
    <section className="grid gap-5" data-testid="project-agent-policy-panel">
      <div className="workbench-panel grid gap-0 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-7">
          <div className="min-w-0">
            <p className="workbench-eyebrow">{t('projectAgentPolicy.eyebrow')}</p>
            <h3 className="mt-2 text-lg font-semibold text-[var(--workbench-text)]">{t('projectAgentPolicy.title')}</h3>
          </div>
          <span className="workbench-badge">{format('projectAgentPolicy.revision', { revision: policy.revision })}</span>
        </div>
        <p className="border-t border-[var(--workbench-border)] px-5 py-3 text-sm font-medium text-[var(--workbench-muted)] sm:px-7">
          {policy.revision === 0
            ? t('projectAgentPolicy.defaults')
            : policy.updatedAt
              ? format('projectAgentPolicy.updatedAt', { time: dateTimeFormat.format(new Date(policy.updatedAt)) })
              : null}
        </p>
        {readOnly ? (
          <p className="border-t border-[var(--workbench-border)] px-5 py-3 text-sm font-medium text-[var(--workbench-muted)] sm:px-7" role="note">
            {t('projectAgentPolicy.readOnly')}
          </p>
        ) : null}
        {hasLoadError ? (
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--workbench-border)] px-5 py-3 sm:px-7">
            <p className="text-sm font-semibold text-[var(--workbench-danger)]" role="alert">
              {t('projectAgentPolicy.loadError')}
            </p>
            <button className="workbench-button-secondary min-h-[44px] px-4" onClick={onRetry} type="button">
              {t('projectAgentPolicy.retry')}
            </button>
          </div>
        ) : null}

        <fieldset className="grid gap-3 border-t border-[var(--workbench-border)] px-5 py-6 sm:px-7" disabled={disabled}>
          <legend className="text-base font-semibold text-[var(--workbench-text)]">
            {t('projectAgentPolicy.runtimes.legend')}
          </legend>
          <div className="grid gap-1" data-testid="project-agent-policy-runtimes">
            {runtimeOptions.map((option) => (
              <label
                className="flex min-h-[44px] items-center gap-3 text-sm font-semibold text-[var(--workbench-text)]"
                key={option.runtime}
              >
                <input
                  aria-describedby={runtimesHelpId}
                  checked={option.allowed}
                  className="h-5 w-5 accent-[var(--workbench-primary)]"
                  type="checkbox"
                  value={option.runtime}
                  onChange={(event) => onDraftChange(
                    toggleProjectAgentRuntime(draft, option.runtime, event.target.checked),
                  )}
                />
                {t(option.labelKey)}
              </label>
            ))}
          </div>
          {draft.allowedRuntimes.length === 0 ? (
            <p className="text-sm font-semibold text-[var(--workbench-text)]" data-testid="project-agent-policy-any">
              {t('projectAgentPolicy.runtimes.any')}
            </p>
          ) : null}
          <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]" id={runtimesHelpId}>
            {t('projectAgentPolicy.runtimes.help')}
          </p>
        </fieldset>

        {activityState === 'hidden' ? null : (
          <section className="grid gap-3 border-t border-[var(--workbench-border)] px-5 py-6 sm:px-7">
            <h4 className="text-base font-semibold text-[var(--workbench-text)]">
              {t('projectAgentPolicy.activity.legend')}
            </h4>
            {activityState === 'loading' ? (
              <p className="text-sm font-medium text-[var(--workbench-muted)]" role="status">
                {t('projectAgentPolicy.activity.loading')}
              </p>
            ) : activityState === 'error' ? (
              <div className="flex flex-wrap items-center gap-3" data-testid="project-agent-policy-activity-error">
                <p className="text-sm font-medium text-[var(--workbench-muted)]" role="note">
                  {t('projectAgentPolicy.activity.loadError')}
                </p>
                <button className="workbench-button-secondary min-h-[44px] px-4" onClick={onRetryActivity} type="button">
                  {t('projectAgentPolicy.activity.retry')}
                </button>
              </div>
            ) : activityRows.length === 0 ? (
              <p className="text-sm font-medium text-[var(--workbench-muted)]" data-testid="project-agent-policy-activity-empty">
                {format(activityPartial ? 'projectAgentPolicy.activity.partialEmpty' : 'projectAgentPolicy.activity.empty', { days: activityDays })}
              </p>
            ) : (
              <ul className="grid gap-2" data-testid="project-agent-policy-activity">
                {activityRows.map((row) => (
                  <li className="flex flex-wrap items-baseline gap-2 text-sm" key={row.runtime}>
                    <span className="font-semibold text-[var(--workbench-text)]">{t(row.labelKey)}</span>
                    <span className="workbench-badge">{format('projectAgentPolicy.activity.runs', { count: row.runCount })}</span>
                    <span className="font-medium text-[var(--workbench-muted)]">{row.agentNames.join(', ')}</span>
                    <span className="font-medium text-[var(--workbench-muted)]">
                      {format('projectAgentPolicy.activity.lastFinishedAt', {
                        time: dateTimeFormat.format(new Date(row.lastFinishedAt)),
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]">
              {format('projectAgentPolicy.activity.help', { days: activityDays })}
            </p>
            {activityPartial && activityState === 'ready' && activityRows.length > 0 ? (
              <p className="text-xs font-semibold leading-5 text-[var(--workbench-text)]" data-testid="project-agent-policy-activity-partial" role="note">
                {t('projectAgentPolicy.activity.partial')}
              </p>
            ) : null}
          </section>
        )}

        {readOnly ? null : (
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--workbench-border)] px-5 py-5 sm:px-7">
            <button
              className="workbench-button-primary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
              data-testid="project-agent-policy-save"
              disabled={!isDirty || isSaving || hasRevisionConflict || feedback?.kind === 'conflict'}
              onClick={onSave}
              type="button"
            >
              {isSaving ? t('projectAgentPolicy.saving') : t('projectAgentPolicy.save')}
            </button>
            <SaveFeedback feedback={hasRevisionConflict ? { kind: 'conflict' } : feedback} format={format} t={t} />
            {hasRevisionConflict || feedback?.kind === 'conflict' ? (
              <button className="workbench-button-secondary min-h-[44px] px-4" disabled={isSaving} onClick={onReload} type="button">
                {t('projectAgentPolicy.reload')}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </section>
  )
}

/** Props of the save outcome message. */
type SaveFeedbackProps = {
  /** Outcome of the latest save. */
  feedback?: ProjectAgentPolicySaveFeedback
  /** Fills placeholders of a message. */
  format: (key: MessageKey, values: Readonly<Record<string, string | number>>) => string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Renders the outcome of the latest save.
 *
 * @param props - Outcome and message helpers.
 * @returns The message, or nothing when there is no outcome.
 */
function SaveFeedback({ feedback, format, t }: SaveFeedbackProps) {
  if (!feedback) return null
  const message = feedback.kind === 'saved'
    ? t('projectAgentPolicy.saved')
    : feedback.kind === 'conflict'
      ? t('projectAgentPolicy.conflict')
      : feedback.kind === 'forbidden'
        ? t('projectAgentPolicy.forbidden')
        : feedback.kind === 'invalid'
          ? format('projectAgentPolicy.invalid', { message: feedback.message })
          : t('projectAgentPolicy.saveError')
  return (
    <p
      className={`text-sm font-semibold ${feedback.kind === 'saved' ? 'text-[var(--workbench-success)]' : 'text-[var(--workbench-danger)]'}`}
      role={feedback.kind === 'saved' ? 'status' : 'alert'}
    >
      {message}
    </p>
  )
}
