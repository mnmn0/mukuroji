import { useState } from 'react'
import type { WorkItemOrigin } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'

/** Props of {@link WorkItemOriginNotice}. */
export type WorkItemOriginNoticeProps = {
  /** Origin of the Work Item's text; absent means a member wrote it. */
  origin: WorkItemOrigin | undefined
  /** Records the viewer's check; omitted when the viewer cannot edit the Work Item. */
  onMarkReviewed?: () => Promise<void>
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
export function WorkItemOriginNotice({ origin, onMarkReviewed, t }: WorkItemOriginNoticeProps) {
  const [state, setState] = useState<'idle' | 'saving' | 'failed'>('idle')
  if (origin === undefined || origin.kind === 'member') return null
  const reviewed = origin.review !== undefined

  /** Saves the check once and reports a failure next to the button. */
  async function markReviewed() {
    if (!onMarkReviewed || state === 'saving') return
    setState('saving')
    try {
      await onMarkReviewed()
      setState('idle')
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
          {state === 'failed' ? (
            <p className="text-xs font-semibold text-[var(--workbench-danger)]" role="alert">{t('workItems.origin.markFailed')}</p>
          ) : null}
        </>
      )}
    </section>
  )
}
