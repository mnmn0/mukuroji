import { useState } from 'react'
import type { WorkItemOrigin } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'

/**
 * Outcome of a check: `sent` once the update went to the screen's save, which shows its own failure
 * and refreshes the Work Item so the notice reads the stored check; `unsaved-edits` when nothing was
 * sent because the text on screen is not the saved text.
 */
export type WorkItemOriginReviewResult = 'sent' | 'unsaved-edits'

/** Props of {@link WorkItemOriginNotice}. */
export type WorkItemOriginNoticeProps = {
  /** Origin of the Work Item's text; absent means a member wrote it. */
  origin: WorkItemOrigin | undefined
  /**
   * Sends the viewer's check; omitted when the viewer cannot edit the Work Item. Resolves to
   * `unsaved-edits` without sending when the title or description on screen differs from the saved text.
   * The notice shows the check as done only once the refreshed origin carries it.
   */
  onMarkReviewed?: () => Promise<WorkItemOriginReviewResult>
  /**
   * Saved title and description as shown. When they change after the notice appeared, for example
   * because a connector sync replaced them, the first press only asks the person to read the new text,
   * so a check never vouches for text the person did not see.
   */
  text: string
  /** Translator for the notice. */
  t: (key: MessageKey) => string
}

/**
 * Tells the viewer that the title and description came from outside the Workspace, and lets a person
 * record that they checked the text so agents may start it (ADR 0148).
 *
 * @param props - Origin, the check action, and the translator.
 * @returns The notice, or nothing for text a member wrote.
 */
export function WorkItemOriginNotice({ origin, onMarkReviewed, text, t }: WorkItemOriginNoticeProps) {
  const [state, setState] = useState<'idle' | 'saving' | 'failed' | 'unsaved-edits' | 'text-changed'>('idle')
  const [readText, setReadText] = useState(text)
  if (origin === undefined || origin.kind === 'member') return null
  const reviewed = origin.review !== undefined

  /** Saves the check once and reports a failure next to the button. */
  async function markReviewed() {
    if (!onMarkReviewed || state === 'saving') return
    if (text !== readText) {
      setReadText(text)
      setState('text-changed')
      return
    }
    setState('saving')
    try {
      setState(await onMarkReviewed() === 'sent' ? 'idle' : 'unsaved-edits')
    } catch {
      setState('failed')
    }
  }

  return (
    <section
      aria-label={t(`workItems.origin.title.${origin.kind}`)}
      className={`grid gap-2 rounded border p-3 text-sm ${reviewed
        ? 'border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)]'
        : 'border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)]'}`}
      data-testid="work-item-origin-notice"
    >
      <p className="font-semibold text-[var(--workbench-text)]">
        {t(`workItems.origin.title.${origin.kind}`)}
        <span className="ml-2 font-medium text-[var(--workbench-muted)]">{t(`workItems.origin.channel.${origin.channel}`)}</span>
      </p>
      {reviewed ? (
        <p className="text-xs text-[var(--workbench-muted)]" data-testid="work-item-origin-reviewed">
          {t('workItems.origin.reviewed')}
          {' '}
          <time dateTime={origin.review?.reviewedAt}>{new Date(origin.review?.reviewedAt ?? '').toLocaleString()}</time>
        </p>
      ) : (
        <>
          <p className="text-xs leading-5 text-[var(--workbench-text)]">{t('workItems.origin.unreviewed')}</p>
          {onMarkReviewed ? (
            <div>
              <button
                className="workbench-button-secondary min-h-11 px-3 text-sm font-semibold"
                data-testid="work-item-origin-mark-reviewed"
                disabled={state === 'saving'}
                onClick={() => { void markReviewed() }}
                type="button"
              >
                {t('workItems.origin.markReviewed')}
              </button>
            </div>
          ) : null}
          {state === 'failed' || state === 'unsaved-edits' || state === 'text-changed' ? (
            <p className="text-xs font-semibold text-[var(--workbench-danger)]" role="alert">
              {t(state === 'failed'
                ? 'workItems.origin.markFailed'
                : state === 'unsaved-edits' ? 'workItems.origin.markUnsaved' : 'workItems.origin.markTextChanged')}
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
