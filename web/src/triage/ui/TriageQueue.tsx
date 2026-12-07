import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import type { TriageEntryState, TriageSourceKind } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import { ClockIcon, ShieldIcon } from '../../shared/ui/icons'
import { resolveTriageDeadline, type TriageDeadline } from '../model/decisions'
import { resolveTriageNavigationIndex } from '../model/keyboard'
import type { TriageQueueFilters } from '../model/queryState'
import type { TriageEntryView } from '../model/triageView'
import { TriageSourceIcon } from './TriageSourceIcon'
import { useMinuteClock } from './useMinuteClock'

/** Props accepted by the receiving list and its filters. */
export type TriageQueueProps = {
  /** Visible permission-safe entries in server deadline order. */
  readonly entries: readonly TriageEntryView[]
  /** Active URL-backed filters. */
  readonly filters: TriageQueueFilters
  /** Whether the first page is loading. */
  readonly isLoading?: boolean
  /** Whether another page is loading. */
  readonly isLoadingMore?: boolean
  /** Whether another page exists. */
  readonly hasMore?: boolean
  /** Whether an AI operation fences navigation. */
  readonly isAiOperationPending?: boolean
  /** Safe load error message. */
  readonly errorMessage?: string
  /** Locale used for dates. */
  readonly locale: 'ja' | 'en'
  /** Selected entry identifier. */
  readonly selectedEntryId?: string
  /** Current time used for deadlines; injectable for stories and tests. */
  readonly now?: Date
  /** Localized message resolver. */
  readonly t: (key: MessageKey) => string
  /** Replaces active filters. */
  readonly onFiltersChange: (filters: TriageQueueFilters) => void
  /** Loads another page. */
  readonly onLoadMore?: () => void
  /** Retries loading. */
  readonly onRetry?: () => void
  /** Opens one entry. */
  readonly onSelectEntry: (entryId: string) => void
}

/** States offered by the state filter, open ones first. */
const entryStates: readonly TriageEntryState[] = [
  'pending',
  'needs-information',
  'snoozed',
  'accepted',
  'duplicate',
  'declined',
]

/** The four receiving routes offered by the source filter. */
const sourceKinds: readonly TriageSourceKind[] = ['form', 'email', 'webhook', 'agent-run']

/** Label of each entry state. */
const stateLabelKeys: Record<TriageEntryState, MessageKey> = {
  accepted: 'triage.state.accepted',
  declined: 'triage.state.declined',
  duplicate: 'triage.state.duplicate',
  'needs-information': 'triage.state.needsInformation',
  pending: 'triage.state.pending',
  snoozed: 'triage.state.snoozed',
}

/** Label of each source channel. */
const sourceLabelKeys: Record<TriageSourceKind, MessageKey> = {
  'agent-run': 'triage.source.agentRun',
  chat: 'triage.source.chat',
  email: 'triage.source.email',
  form: 'triage.source.form',
  'manual-handoff': 'triage.source.manualHandoff',
  webhook: 'triage.source.webhook',
}

/**
 * Renders the receiving list in promised-deadline order with search, state, and route filters.
 *
 * @param props - Entries, filters, and callbacks.
 * @returns The keyboard-navigable receiving list.
 */
export function TriageQueue({
  entries,
  errorMessage,
  filters,
  hasMore = false,
  isAiOperationPending = false,
  isLoading = false,
  isLoadingMore = false,
  locale,
  now,
  onFiltersChange,
  onLoadMore,
  onRetry,
  onSelectEntry,
  selectedEntryId,
  t,
}: TriageQueueProps) {
  const rowButtons = useRef(new Map<string, HTMLButtonElement>())
  const rowStatusIdPrefix = useId()
  const clock = useMinuteClock(!now)
  const currentTime = now ?? clock

  /** Moves selection with arrow, Home, and End keys. */
  const handleRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (isAiOperationPending) return
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    const nextIndex = resolveTriageNavigationIndex(index, event.key, entries.length)
    if (nextIndex === undefined) return
    const nextEntry = entries[nextIndex]
    if (!nextEntry) return
    event.preventDefault()
    onSelectEntry(nextEntry.entry.id)
    rowButtons.current.get(nextEntry.entry.id)?.focus()
  }

  return (
    <section
      aria-label={t('triage.queue.aria')}
      className="min-w-0 border-r border-[var(--workbench-border)] bg-surface max-[860px]:border-r-0"
      data-testid="triage-queue"
    >
      <div className="grid gap-2 border-b border-[var(--workbench-border)] p-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-base font-semibold text-[var(--workbench-text)]">
            {t('triage.queue.title')}
          </h2>
          <span className="text-xs font-semibold tabular-nums text-[var(--workbench-muted)]">
            {t('triage.queue.visibleCount').replace('{count}', String(entries.length))}
          </span>
        </div>
        <label className="grid">
          <span className="sr-only">{t('triage.filter.search')}</span>
          <input
            className="workbench-input min-h-11 px-3 text-sm"
            disabled={isAiOperationPending}
            onChange={(event) => onFiltersChange({
              ...filters,
              query: event.target.value || undefined,
            })}
            placeholder={t('triage.filter.searchPlaceholder')}
            type="search"
            value={filters.query ?? ''}
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <FilterSelect
            disabled={isAiOperationPending}
            label={t('triage.filter.state')}
            onChange={(value) => onFiltersChange({
              ...filters,
              state: entryStates.find((state) => state === value),
            })}
            value={filters.state ?? ''}
          >
            <option value="">{t('triage.filter.allStates')}</option>
            {entryStates.map((state) => (
              <option key={state} value={state}>{t(stateLabelKeys[state])}</option>
            ))}
          </FilterSelect>
          <FilterSelect
            disabled={isAiOperationPending}
            label={t('triage.filter.source')}
            onChange={(value) => onFiltersChange({
              ...filters,
              source: sourceKinds.find((source) => source === value),
            })}
            value={filters.source ?? ''}
          >
            <option value="">{t('triage.filter.allSources')}</option>
            {sourceKinds.map((source) => (
              <option key={source} value={source}>{t(sourceLabelKeys[source])}</option>
            ))}
          </FilterSelect>
        </div>
      </div>

      {isLoading ? (
        <QueueSkeleton label={t('triage.queue.loading')} />
      ) : errorMessage ? (
        <div className="grid justify-items-start gap-3 p-5" role="alert">
          <p className="text-sm font-semibold text-fg-red-700">{errorMessage}</p>
          {onRetry ? (
            <button className="workbench-button-secondary min-h-11 px-4" disabled={isAiOperationPending} onClick={onRetry} type="button">
              {t('triage.queue.retry')}
            </button>
          ) : null}
        </div>
      ) : entries.length === 0 ? (
        <div className="grid min-h-52 place-items-center p-6 text-center">
          <div>
            <p className="text-sm font-semibold text-[var(--workbench-text)]">
              {hasActiveFilters(filters) ? t('triage.queue.filteredEmpty') : t('triage.queue.empty')}
            </p>
            {hasActiveFilters(filters) ? (
              <button
                className="mt-3 min-h-11 px-3 text-sm font-semibold text-[var(--workbench-primary-text)]"
                disabled={isAiOperationPending}
                onClick={() => onFiltersChange({})}
                type="button"
              >
                {t('triage.filter.clear')}
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <ul className="divide-y divide-[var(--workbench-border)]" data-testid="triage-entry-list">
          {entries.map((view, index) => {
            const entry = view.entry
            const isSelected = entry.id === selectedEntryId
            const deadline = resolveTriageDeadline(entry, currentTime)
            const statusId = `${rowStatusIdPrefix}-status-${index}`
            return (
              <li
                className={isSelected ? 'bg-[var(--workbench-sidebar-active)]' : 'bg-surface hover:bg-[var(--workbench-surface-muted)]'}
                key={entry.id}
              >
                <button
                  aria-current={isSelected ? 'true' : undefined}
                  aria-describedby={statusId}
                  aria-label={t('triage.queue.openEntry').replace('{title}', view.title ?? entry.id)}
                  className="flex min-h-11 w-full items-start gap-3 px-3 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--workbench-focus)]"
                  data-testid={`triage-entry-${entry.id}`}
                  data-triage-entry-id={entry.id}
                  disabled={isAiOperationPending}
                  onClick={() => onSelectEntry(entry.id)}
                  onKeyDown={(event) => handleRowKeyDown(event, index)}
                  ref={(element) => {
                    if (element) rowButtons.current.set(entry.id, element)
                    else rowButtons.current.delete(entry.id)
                  }}
                  tabIndex={isSelected || (!selectedEntryId && index === 0) ? 0 : -1}
                  type="button"
                >
                  <span className="mt-0.5 grid h-8 w-8 flex-none place-items-center rounded-md border border-[var(--workbench-border)] text-[var(--workbench-muted)]">
                    <TriageSourceIcon className="h-4 w-4 fill-none stroke-current stroke-2 [stroke-linecap:round] [stroke-linejoin:round]" source={entry.source.kind} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-2" id={statusId}>
                      <DeadlineLabel deadline={deadline} locale={locale} t={t} />
                      {entry.state !== 'pending' ? (
                        <span className="flex-none text-xs font-semibold text-[var(--workbench-muted)]">
                          {t(stateLabelKeys[entry.state])}
                        </span>
                      ) : null}
                    </span>
                    <strong className="mt-1 line-clamp-2 text-sm text-[var(--workbench-text)]">
                      {view.title ?? t('triage.permission.restrictedTitle')}
                    </strong>
                    <span className="mt-1 flex min-w-0 items-center gap-1 text-xs font-medium text-[var(--workbench-muted)]">
                      {entry.permission.visibility !== 'full' ? (
                        <ShieldIcon className="h-3.5 w-3.5 flex-none fill-none stroke-current stroke-2 [stroke-linecap:round] [stroke-linejoin:round]" />
                      ) : null}
                      <span className="truncate">
                        {entry.permission.visibility === 'denied'
                          ? t('triage.permission.denied')
                          : `${t(sourceLabelKeys[entry.source.kind])} · ${entry.requester.displayName}`}
                      </span>
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {hasMore ? (
        <div className="border-t border-[var(--workbench-border)] p-4 text-center">
          <button
            className="workbench-button-secondary min-h-11 px-5"
            disabled={isLoadingMore}
            onClick={onLoadMore}
            type="button"
          >
            {isLoadingMore ? t('triage.queue.loadingMore') : t('triage.queue.loadMore')}
          </button>
        </div>
      ) : null}
    </section>
  )
}

/**
 * Renders the promised deadline of one row, colored only when it is overdue or near.
 *
 * @param props - Deadline, locale, and translator.
 * @returns A short deadline label.
 */
function DeadlineLabel({ deadline, locale, t }: {
  deadline: TriageDeadline
  locale: 'ja' | 'en'
  t: (key: MessageKey) => string
}) {
  if (deadline.tone === 'decided') return <span />
  if (deadline.tone === 'snoozed') {
    return (
      <span className="text-xs font-semibold text-[var(--workbench-muted)]" data-deadline="snoozed">
        {deadline.dueAt
          ? t('triage.deadline.snoozedUntil').replace('{date}', formatDeadline(deadline.dueAt, locale))
          : t('triage.state.snoozed')}
      </span>
    )
  }
  if (deadline.tone === 'none' || !deadline.dueAt || deadline.remainingHours === undefined) {
    return (
      <span className="text-xs font-semibold text-[var(--workbench-muted)]" data-deadline="none">
        {t('triage.deadline.none')}
      </span>
    )
  }
  const hours = Math.max(1, Math.abs(deadline.remainingHours))
  const relative = deadline.tone === 'overdue'
    ? hours >= 48
      ? t('triage.deadline.overdueDays').replace('{days}', String(Math.floor(hours / 24)))
      : t('triage.deadline.overdue').replace('{hours}', String(hours))
    : deadline.tone === 'soon'
      ? t('triage.deadline.remaining').replace('{hours}', String(Math.abs(deadline.remainingHours)))
      : t('triage.deadline.until').replace('{date}', formatDeadline(deadline.dueAt, locale))
  const tone = deadline.tone === 'overdue'
    ? 'text-[var(--workbench-danger)]'
    : deadline.tone === 'soon'
      ? 'text-[var(--workbench-primary-text)]'
      : 'text-[var(--workbench-muted)]'
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold ${tone}`} data-deadline={deadline.tone}>
      <ClockIcon className="h-3.5 w-3.5 fill-none stroke-current stroke-2 [stroke-linecap:round] [stroke-linejoin:round]" />
      {relative}
    </span>
  )
}

/** Renders one labeled filter select. */
function FilterSelect({ children, disabled = false, label, onChange, value }: {
  children: ReactNode
  disabled?: boolean
  label: string
  onChange: (value: string) => void
  value: string
}) {
  return (
    <label className="grid">
      <span className="sr-only">{label}</span>
      <select
        aria-label={label}
        className="workbench-input min-h-11 min-w-0 px-2 text-sm"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {children}
      </select>
    </label>
  )
}

/** Renders placeholder rows while the list loads. */
function QueueSkeleton({ label }: { label: string }) {
  return (
    <div aria-label={label} className="divide-y divide-[var(--workbench-border)]" role="status">
      {[0, 1, 2, 3].map((index) => (
        <div className="animate-pulse px-4 py-4 motion-reduce:animate-none" key={index}>
          <div className="h-4 w-2/3 rounded bg-slate-200" />
          <div className="mt-3 h-3 w-1/2 rounded bg-slate-100" />
        </div>
      ))}
    </div>
  )
}

/** Checks whether any filter is active. */
function hasActiveFilters(filters: TriageQueueFilters) {
  return Boolean(
    filters.query || filters.state || filters.source,
  )
}

/** Formats a deadline as a short month, day, and time. */
function formatDeadline(value: string, locale: 'ja' | 'en') {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    month: 'numeric',
  }).format(date)
}
