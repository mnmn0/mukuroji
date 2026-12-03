import { useState } from 'react'
import type {
  RequestAttachment,
  RequestLocale,
  RequestSubmissionMessage,
} from '@mukuroji/contracts'
import type { RequestSubmissionAnswerRow } from '../../requests/model/requestForm'
import { resolveRequestLocalizedText } from '../../requests/model/requestFormLogic'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'

/** Full answers, conversation, and attachments of a form-backed request, as shown on the intake detail. */
export type TriageFormThreadData = {
  /** Complete stored answers in form field order, without the queue preview's length limit. */
  readonly answers: readonly RequestSubmissionAnswerRow[]
  /** Default locale of the submitted form version, used when a label lacks the viewer's locale. */
  readonly formDefaultLocale: RequestLocale
  /** Messages exchanged with the requester, oldest first. */
  readonly messages: readonly RequestSubmissionMessage[]
  /** Files the requester uploaded with the form. */
  readonly attachments: readonly RequestAttachment[]
  /**
   * Opens one scan-approved attachment in a new tab.
   *
   * @param attachmentId - Attachment to open.
   */
  readonly onOpenAttachment: (attachmentId: string) => Promise<void>
}

/** Load state of the form submission shown on the intake detail. */
export type TriageFormThreadState =
  | {
      /** The submission is still loading. */
      readonly kind: 'loading'
    }
  | {
      /** The submission could not be loaded; answers and replies are not known to be empty. */
      readonly kind: 'error'
      /** Loads the submission again. */
      readonly onRetry: () => void
    }
  | ({
      /** The submission loaded. */
      readonly kind: 'ready'
    } & TriageFormThreadData)

/** Props accepted by {@link TriageFormThread}. */
export type TriageFormThreadProps = {
  /** Submission content, or its load state. */
  readonly thread: TriageFormThreadState
  /** Locale used for timestamps. */
  readonly locale: Locale
  /** Translator for labels. */
  readonly t: (key: MessageKey) => string
}

const scanStatusLabelKeys: Record<RequestAttachment['scanStatus'], MessageKey> = {
  available: 'requests.scanStatus.available',
  blocked: 'requests.scanStatus.blocked',
  failed: 'requests.scanStatus.failed',
  pending: 'requests.scanStatus.pending',
  scanning: 'requests.scanStatus.scanning',
}

const directionLabelKeys: Record<RequestSubmissionMessage['direction'], MessageKey> = {
  internal: 'requests.messageDirection.internal',
  requester: 'requests.messageDirection.requester',
}

/**
 * Shows the requester's replies and uploaded files so the intake operator can read them before
 * deciding. Attachments open only after the malware scan made them available.
 *
 * @param props - Thread data, locale, and translator.
 * @returns The attachment and conversation sections, or nothing when both are empty.
 */
export function TriageFormThread({ locale, t, thread }: TriageFormThreadProps) {
  const [openingAttachmentId, setOpeningAttachmentId] = useState<string>()
  const [failedAttachmentId, setFailedAttachmentId] = useState<string>()
  if (thread.kind === 'loading') {
    return (
      <p className="text-sm font-semibold text-[var(--workbench-muted)]" data-testid="triage-form-thread" role="status">
        {t('triage.formThread.loading')}
      </p>
    )
  }
  if (thread.kind === 'error') {
    return (
      <div
        className="flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-700"
        data-testid="triage-form-thread"
        role="alert"
      >
        <span>{t('triage.formThread.loadError')}</span>
        <button className="workbench-button-secondary min-h-11 px-3" onClick={thread.onRetry} type="button">
          {t('triage.formThread.retry')}
        </button>
      </div>
    )
  }
  if (thread.answers.length === 0 && thread.attachments.length === 0 && thread.messages.length === 0) {
    return null
  }

  return (
    <div className="grid gap-6" data-testid="triage-form-thread">
      {thread.answers.length > 0 ? (
        <section>
          <h3 className="mb-3 text-xs font-bold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">{t('requests.detail.answers')}</h3>
          <dl className="grid gap-2">
            {thread.answers.map((answer) => (
              <div className="rounded-lg border border-[var(--workbench-border)] bg-surface px-4 py-3" key={answer.fieldId}>
                <dt className="text-xs font-bold text-[var(--workbench-muted)]">
                  {resolveRequestLocalizedText(answer.label, locale, thread.formDefaultLocale) || answer.fieldId}
                </dt>
                <dd className="mt-2 whitespace-pre-wrap break-words text-sm font-medium text-[var(--workbench-text)]">
                  {formatAnswer(answer, locale, thread.formDefaultLocale, t)}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
      {thread.attachments.length > 0 ? (
        <section>
          <h3 className="mb-3 text-xs font-bold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">{t('requests.detail.attachments')}</h3>
          <ul className="grid gap-2">
            {thread.attachments.map((attachment) => (
              <li className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-border)] px-4 py-3 text-sm font-semibold" key={attachment.id}>
                <span className="min-w-0 truncate">{attachment.fileName}</span>
                <span className="flex flex-none items-center gap-2">
                  <span className="workbench-badge">{t(scanStatusLabelKeys[attachment.scanStatus])}</span>
                  {attachment.scanStatus === 'available' ? (
                    <button
                      className="workbench-button-secondary min-h-11 px-3"
                      disabled={openingAttachmentId === attachment.id}
                      onClick={() => {
                        setOpeningAttachmentId(attachment.id)
                        setFailedAttachmentId(undefined)
                        void thread.onOpenAttachment(attachment.id)
                          .catch(() => setFailedAttachmentId(attachment.id))
                          .finally(() => setOpeningAttachmentId(undefined))
                      }}
                      type="button"
                    >
                      {openingAttachmentId === attachment.id
                        ? t('requests.detail.openingAttachment')
                        : t('requests.detail.openAttachment')}
                    </button>
                  ) : null}
                </span>
                {failedAttachmentId === attachment.id ? (
                  <span className="basis-full text-xs font-semibold text-fg-red-700" role="alert">{t('requests.detail.attachmentError')}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {thread.messages.length > 0 ? (
        <section>
          <h3 className="mb-3 text-xs font-bold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">{t('requests.detail.messages')}</h3>
          <ol className="grid gap-2">
            {thread.messages.map((message) => (
              <li
                className={`rounded-lg border px-4 py-3 ${message.direction === 'internal' ? 'border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)]' : 'border-[var(--workbench-border)] bg-surface'}`}
                key={message.id}
              >
                <p className="text-xs font-bold text-[var(--workbench-muted)]">
                  {t(directionLabelKeys[message.direction])} · {formatMessageTime(message.createdAt, locale)}
                </p>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm font-medium leading-6 text-[var(--workbench-text)]">{message.body}</p>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  )
}

/**
 * Formats a message timestamp in the viewer's locale.
 *
 * @param value - ISO timestamp.
 * @param locale - Viewer locale.
 * @returns A short date and time, or the raw value when it cannot be parsed.
 */
function formatMessageTime(value: string, locale: Locale) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

/**
 * Formats one stored answer with option labels in the viewer's locale.
 *
 * @param answer - Stored answer with its field label and options.
 * @param locale - Viewer locale.
 * @param defaultLocale - Form default locale for missing translations.
 * @param t - Translator for yes / no values.
 * @returns Display text for the answer.
 */
function formatAnswer(
  answer: RequestSubmissionAnswerRow,
  locale: Locale,
  defaultLocale: RequestLocale,
  t: (key: MessageKey) => string,
) {
  const optionLabels = new Map(answer.options.map((option) => [
    option.id,
    resolveRequestLocalizedText(option.label, locale, defaultLocale) || option.id,
  ]))
  /** Shows an option's label instead of its stored ID. */
  const formatValue = (value: string) => optionLabels.get(value) ?? value
  if (Array.isArray(answer.value)) return answer.value.map(formatValue).join(', ')
  if (typeof answer.value === 'boolean') {
    return answer.value ? t('requests.boolean.true') : t('requests.boolean.false')
  }
  return typeof answer.value === 'string' ? formatValue(answer.value) : String(answer.value)
}
