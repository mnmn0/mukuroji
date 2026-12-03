import { useState } from 'react'
import type { RequestAttachment, RequestSubmissionMessage } from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'

/** Requester conversation and attachments of a form-backed request, as shown on the intake detail. */
export type TriageFormThreadData = {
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

/** Props accepted by {@link TriageFormThread}. */
export type TriageFormThreadProps = {
  /** Conversation and attachments to render. */
  readonly thread: TriageFormThreadData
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
  if (thread.attachments.length === 0 && thread.messages.length === 0) return null

  return (
    <div className="grid gap-6" data-testid="triage-form-thread">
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
