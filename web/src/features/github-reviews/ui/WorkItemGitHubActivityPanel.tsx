import type { GitHubActivityItem, GitHubActivityKind, GitHubActivityResponse } from '@mukuroji/contracts'
import { useMemo } from 'react'
import { createTranslator, type Locale, type MessageKey } from '../../../shared/i18n/i18n'
import { useWorkItemGitHubActivityQuery } from '../queries/useGitHubReviewsQueries'

/** Inputs of the Work Item GitHub activity panel. */
export type WorkItemGitHubActivityPanelProps = {
  /** Listing, or `undefined` while loading or after a failure. */
  activity?: GitHubActivityResponse
  /** Whether the first read is running. */
  isLoading: boolean
  /** Whether the read failed. */
  hasLoadError: boolean
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Formats an ISO timestamp. */
  formatDateTime: (value: string) => string
  /** Reads the listing again. */
  onReload: () => void
}

/** Inputs of the panel bound to the API. */
export type WorkItemGitHubActivityPanelContainerProps = {
  /** Access token of the member. */
  accessToken: string
  /** Locale of the screen. */
  locale: Locale
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item whose key the items mention. */
  workItemId: string
}

/** Label of each kind of item. */
const KIND_KEYS = {
  issue: 'githubActivity.kind.issue',
  'pull-request': 'githubActivity.kind.pullRequest',
  comment: 'githubActivity.kind.comment',
  review: 'githubActivity.kind.review',
  'review-comment': 'githubActivity.kind.reviewComment',
  'check-suite': 'githubActivity.kind.checkSuite',
  commit: 'githubActivity.kind.commit',
  document: 'githubActivity.kind.document',
} as const satisfies Record<GitHubActivityKind, MessageKey>

/**
 * Loads the GitHub activity of a Work Item and shows it.
 *
 * @param props - Session, locale, and the Work Item.
 * @returns The panel.
 */
export function WorkItemGitHubActivityPanelContainer({ accessToken, locale, teamId, workItemId }: WorkItemGitHubActivityPanelContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const { data, error, isLoading, mutate } = useWorkItemGitHubActivityQuery(accessToken, teamId, workItemId)
  const formatter = useMemo(
    () => new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }),
    [locale],
  )
  return (
    <WorkItemGitHubActivityPanel
      formatDateTime={(value) => formatter.format(new Date(value))}
      hasLoadError={Boolean(error)}
      isLoading={isLoading}
      t={t}
      onReload={() => void mutate()}
      {...(data ? { activity: data } : {})}
    />
  )
}

/**
 * Lists the GitHub issues, pull requests, comments, reviews, checks, commits, and documents that
 * mention a Work Item's key, each linking to GitHub.
 *
 * @param props - Listing, state, and formatters.
 * @returns The panel.
 */
export function WorkItemGitHubActivityPanel({ activity, isLoading, hasLoadError, t, formatDateTime, onReload }: WorkItemGitHubActivityPanelProps) {
  return (
    <section className="border-t border-[var(--workbench-border)] bg-surface px-6 py-6" data-testid="work-item-github-activity-panel">
      <h2 className="workbench-eyebrow text-[var(--workbench-muted)]">{t('githubActivity.title')}</h2>
      <p className="mt-2 text-sm font-medium leading-5 text-[var(--workbench-muted)]">{t('githubActivity.description')}</p>
      {hasLoadError ? (
        <div className="mt-4 flex flex-wrap items-center gap-3 text-sm text-[var(--workbench-muted)]" role="alert">
          <span>{t('githubActivity.loadError')}</span>
          <button className="workbench-button-secondary min-h-9 px-3" onClick={onReload} type="button">{t('githubActivity.retry')}</button>
        </div>
      ) : isLoading || !activity ? (
        <p className="mt-4 text-sm text-[var(--workbench-muted)]" role="status">{t('githubActivity.loading')}</p>
      ) : activity.items.length === 0 ? (
        <>
          <p className="mt-4 text-sm text-[var(--workbench-muted)]">{t('githubActivity.empty')}</p>
          {/* Nothing the member may read can still come with a cut listing. */}
          {activity.truncated ? (
            <p className="mt-3 text-xs font-medium text-[var(--workbench-muted)]" role="status">{t('githubActivity.truncated')}</p>
          ) : null}
        </>
      ) : (
        <>
          <ul className="mt-4 grid gap-2">
            {activity.items.map((item, index) => (
              // Items without their own page share a URL, so the position keeps keys distinct.
              <ActivityRow formatDateTime={formatDateTime} item={item} key={`${index}:${item.kind}:${item.url}`} t={t} />
            ))}
          </ul>
          {activity.truncated ? (
            <p className="mt-3 text-xs font-medium text-[var(--workbench-muted)]" role="status">{t('githubActivity.truncated')}</p>
          ) : null}
        </>
      )}
    </section>
  )
}

/**
 * Renders one item.
 *
 * @param props - Item and formatters.
 * @param props.item - Listed item.
 * @param props.t - Localized message resolver.
 * @param props.formatDateTime - Formats an ISO timestamp.
 * @returns The row.
 */
function ActivityRow({ item, t, formatDateTime }: {
  item: GitHubActivityItem
  t: (key: MessageKey) => string
  formatDateTime: (value: string) => string
}) {
  const place = item.path ?? (item.number === undefined ? item.branch : `#${item.number}`)
  return (
    <li className="min-w-0 rounded-md border border-[var(--workbench-border)] px-3 py-2" data-testid="work-item-github-activity">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-medium text-[var(--workbench-muted)]">
        <span className="workbench-badge">{t(KIND_KEYS[item.kind])}</span>
        <span className="break-all font-mono">{place === undefined ? item.repository : `${item.repository} ${place}`}</span>
        {item.state ? <span>{item.state}</span> : null}
      </div>
      <a
        className="mt-1 block truncate text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
        href={item.url}
        referrerPolicy="no-referrer"
        rel="noopener noreferrer nofollow"
        target="_blank"
      >
        {/* Comments and reviews have no title; the link still needs visible text and a name. */}
        {item.title.trim() === '' ? t('githubReviews.openOnGitHub') : item.title}
      </a>
      {item.excerpt ? <p className="mt-1 line-clamp-2 break-words text-xs text-[var(--workbench-muted)]">{item.excerpt}</p> : null}
      <p className="mt-1 text-xs text-[var(--workbench-muted)]">
        {item.authorLogin ? `${item.authorLogin} · ` : ''}{formatDateTime(item.updatedAt)}
      </p>
    </li>
  )
}
