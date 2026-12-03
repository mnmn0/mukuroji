import {
  AI_ASK_MAX_QUESTION_LENGTH,
  type Precedent,
  type PrecedentMatchField,
  type PrecedentSearchResponse,
} from '@mukuroji/contracts'
import { useId, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'

/** Props of the pure precedent search screen (#865, ADR 0136). */
export type PrecedentSearchViewProps = {
  /** What the member is looking for, as typed. */
  question: string
  /** Updates the question. */
  onQuestionChange: (question: string) => void
  /** Searches the closed Projects. */
  onSearch: () => void
  /** Whether the session can call the API. */
  canSearch?: boolean
  /** Whether a search is running. */
  isSearching?: boolean
  /** Whether the last search failed. */
  hasSearchError?: boolean
  /** Result of the last search. */
  result?: PrecedentSearchResponse
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Message key of each match field. */
const matchFieldKeys: Record<PrecedentMatchField, MessageKey> = {
  name: 'precedents.match.name',
  tag: 'precedents.match.tag',
  purpose: 'precedents.match.purpose',
  description: 'precedents.match.description',
  summary: 'precedents.match.summary',
  lesson: 'precedents.match.lesson',
  'work-item': 'precedents.match.work-item',
}

/**
 * Renders the precedent search: a question, then closed Projects closest first, each with why it
 * is close and what it kept, so the member sees what is there before opening it.
 *
 * @param props - Question, search state, result, and copy.
 * @returns The screen.
 */
export function PrecedentSearchView({
  canSearch = true,
  hasSearchError = false,
  isSearching = false,
  locale,
  onQuestionChange,
  onSearch,
  question,
  result,
  t,
}: PrecedentSearchViewProps) {
  const questionId = useId()
  const hintId = useId()
  const resultsTitleId = useId()
  const trimmed = question.trim()

  /** Starts the search from an explicit submit. */
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSearch || isSearching || !trimmed) return
    onSearch()
  }

  return (
    <div className="grid max-w-[880px] gap-6" data-testid="precedent-search">
      <form className="grid gap-2" onSubmit={handleSubmit}>
        <label className="text-app-body font-semibold text-[var(--workbench-text)]" htmlFor={questionId}>
          {t('precedents.question.label')}
        </label>
        <textarea
          aria-describedby={hintId}
          className="workbench-input min-h-[88px] w-full resize-y px-3 py-2"
          id={questionId}
          maxLength={AI_ASK_MAX_QUESTION_LENGTH}
          onChange={(event) => onQuestionChange(event.target.value)}
          placeholder={t('precedents.question.placeholder')}
          value={question}
        />
        <p className="text-app-caption text-[var(--workbench-muted)]" id={hintId}>
          {t('precedents.question.hint')}
        </p>
        <div>
          <button
            className="workbench-button-primary min-h-[44px] px-4 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!canSearch || isSearching || !trimmed}
            type="submit"
          >
            {isSearching ? t('precedents.searching') : t('precedents.search')}
          </button>
        </div>
      </form>

      {hasSearchError ? (
        <p className="text-app-body font-semibold text-[var(--workbench-danger)]" role="alert">
          {t('precedents.error')}
        </p>
      ) : null}

      {result ? (
        <section aria-labelledby={resultsTitleId} className="grid gap-3">
          <div className="border-b border-[var(--workbench-border)] pb-3">
            <h2 className="text-app-body font-semibold text-[var(--workbench-text)]" id={resultsTitleId}>
              {t('precedents.results.title')}
            </h2>
            {result.terms.length > 0 ? (
              <p className="mt-1 text-app-caption text-[var(--workbench-muted)]">
                {t('precedents.results.terms').replace('{terms}', result.terms.join(' / '))}
              </p>
            ) : null}
            {result.incomplete ? (
              <p className="mt-1 text-app-caption text-[var(--workbench-muted)]" role="note">
                {t('precedents.results.incomplete')}
              </p>
            ) : null}
          </div>
          {result.precedents.length === 0 ? (
            <p className="text-app-body text-[var(--workbench-muted)]" role="status">{t('precedents.results.empty')}</p>
          ) : (
            <ol className="grid gap-3">
              {result.precedents.map((precedent) => (
                <PrecedentCard key={`${precedent.teamId}/${precedent.projectId}`} locale={locale} precedent={precedent} t={t} />
              ))}
            </ol>
          )}
        </section>
      ) : null}
    </div>
  )
}

/** Props of one precedent. */
type PrecedentCardProps = {
  /** Precedent. */
  precedent: Precedent
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Formats an ISO date or time as a calendar date in the viewer's locale.
 *
 * @param value - `YYYY-MM-DD` or ISO 8601 time.
 * @param locale - Viewer's locale.
 * @returns The date, or the value as given when it cannot be read.
 */
function formatDate(value: string, locale: Locale): string {
  const date = new Date(value.length === 10 ? `${value}T00:00:00Z` : value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    dateStyle: 'medium',
    ...(value.length === 10 ? { timeZone: 'UTC' } : {}),
  }).format(date)
}

/**
 * Renders one precedent: what it was, why it is close, and what it kept.
 *
 * @param props - Precedent, locale, and copy.
 * @returns The card.
 */
function PrecedentCard({ locale, precedent, t }: PrecedentCardProps) {
  const titleId = useId()
  const { records } = precedent
  const period = precedent.plannedStartDate && precedent.plannedEndDate
    ? `${formatDate(precedent.plannedStartDate, locale)} – ${formatDate(precedent.plannedEndDate, locale)}`
    : undefined
  return (
    <li
      aria-labelledby={titleId}
      className="grid gap-3 rounded-lg border border-[var(--workbench-border)] bg-surface p-4"
      data-testid={`precedent-${precedent.projectId}`}
    >
      <div className="grid gap-1">
        <Link
          className="inline-flex min-h-[44px] items-center font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
          id={titleId}
          to={precedent.href}
        >
          <span className="min-w-0 break-words">{precedent.name}</span>
        </Link>
        <p className="text-app-caption text-[var(--workbench-muted)]">
          {[
            precedent.closedAt ? t('precedents.closedAt').replace('{date}', formatDate(precedent.closedAt, locale)) : undefined,
            period,
          ].filter(Boolean).join(' · ')}
        </p>
        {precedent.tags.length > 0 ? (
          <ul aria-label={t('precedents.tags')} className="flex flex-wrap gap-1.5">
            {precedent.tags.map((tag) => (
              <li className="rounded-full bg-[var(--workbench-surface-muted)] px-2 py-0.5 text-[11px] text-[var(--workbench-text)]" key={tag}>{tag}</li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="grid gap-1">
        <h3 className="text-app-caption font-semibold text-[var(--workbench-text)]">{t('precedents.why')}</h3>
        <ul className="grid gap-1">
          {precedent.matches.map((match) => (
            <li className="grid gap-0.5 sm:grid-cols-[96px_minmax(0,1fr)] sm:gap-2" key={`${match.field}-${match.term}`}>
              <span className="text-app-caption font-semibold text-[var(--workbench-muted)]">{t(matchFieldKeys[match.field])}</span>
              <span className="min-w-0 break-words text-app-caption text-[var(--workbench-text)]">{match.text}</span>
            </li>
          ))}
        </ul>
        {precedent.matchedWorkItems.length > 0 ? (
          <ul aria-label={t('precedents.matchedWorkItems')} className="grid gap-0.5">
            {precedent.matchedWorkItems.map((workItem) => (
              <li key={workItem.workItemId}>
                <Link
                  className="inline-flex min-h-[44px] items-center text-app-caption font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
                  to={workItem.href}
                >
                  <span className="min-w-0 break-words">{workItem.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="grid gap-1">
        <h3 className="text-app-caption font-semibold text-[var(--workbench-text)]">{t('precedents.records')}</h3>
        <ul className="grid gap-1 text-app-caption sm:grid-cols-2">
          <li className={records.retrospective === 'confirmed' ? 'text-[var(--workbench-text)]' : 'font-semibold text-[var(--workbench-muted)]'}>
            {records.retrospective === 'confirmed'
              ? t('precedents.records.retrospectiveConfirmed').replace('{count}', String(records.lessonCount))
              : t('precedents.records.retrospectiveUnconfirmed')}
          </li>
          <li className="text-[var(--workbench-text)]">
            {records.workItemCount === undefined
              ? t('precedents.records.workItemsUnread')
              : t('precedents.records.workItems')
                  .replace('{count}', String(records.workItemCount))
                  .replace('{completed}', String(records.completedWorkItemCount ?? 0))}
          </li>
          {records.workItemCount !== undefined ? (
            <li className={records.actualDatesCount ? 'text-[var(--workbench-text)]' : 'font-semibold text-[var(--workbench-muted)]'}>
              {records.actualDatesCount
                ? t('precedents.records.actualDates').replace('{count}', String(records.actualDatesCount))
                : t('precedents.records.noActualDates')}
            </li>
          ) : null}
        </ul>
      </div>
    </li>
  )
}
