import type { AnalyticsReport } from '@mukuroji/contracts'
import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import { formatAnalyticsWarning } from '../model/analyticsWarning'
import { formatMetricValue } from '../model/metricValue'
import {
  scorecardAreaKeys,
  TEAM_SCORECARD_PERIODS,
  type ScorecardSection,
  type TeamScorecardPeriod,
} from '../model/teamScorecard'

/** Tabs of the Team analytics screen. */
export type TeamAnalyticsTab = 'scorecard' | 'reports'

/** Props of {@link TeamAnalyticsView}. */
export type TeamAnalyticsViewProps = {
  /** Tab on screen. */
  tab: TeamAnalyticsTab
  /** Days the scorecard covers. */
  period: TeamScorecardPeriod
  /** Scorecard areas with their answers. */
  sections: readonly ScorecardSection[]
  /** Whether the scorecard query is running without a result yet. */
  isScorecardLoading: boolean
  /** Whether the scorecard query failed. */
  hasScorecardError: boolean
  /** Saved reports, the Team's own first. */
  reports: readonly AnalyticsReport[]
  /** Whether the report list is loading without a result yet. */
  isReportsLoading: boolean
  /** Whether the report list failed to load. */
  hasReportsError: boolean
  /** Locale used for values. */
  locale: Locale
  /** Builds the URL that opens a saved report in the report editor. */
  reportPath: (report: AnalyticsReport) => string
  /** URL of the report editor for a new report. */
  newReportPath: string
  /** Switches the tab. */
  onTabChange: (tab: TeamAnalyticsTab) => void
  /** Switches the scorecard period. */
  onPeriodChange: (period: TeamScorecardPeriod) => void
  /** Runs the failed scorecard query again. */
  onRetryScorecard: () => void
  /** Reads the report list again. */
  onRetryReports: () => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Team analytics: the scorecard asked as questions, and the saved reports with their metrics and deliveries.
 *
 * @param props - Tab state, scorecard answers, and saved reports.
 * @returns The analytics screen body.
 */
export function TeamAnalyticsView(props: TeamAnalyticsViewProps) {
  const { onTabChange, tab, t } = props
  const baseId = useId()
  const tabRefs = useRef<Partial<Record<TeamAnalyticsTab, HTMLButtonElement | null>>>({})
  const tabs: Array<{ id: TeamAnalyticsTab; label: string }> = [
    { id: 'scorecard', label: t('analytics.team.tab.scorecard') },
    { id: 'reports', label: t('analytics.team.tab.reports') },
  ]
  /**
   * Moves between tabs with the arrow, Home and End keys.
   *
   * @param event - Key event on a tab.
   * @param current - Tab that has focus.
   */
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: TeamAnalyticsTab) => {
    const ids = tabs.map((item) => item.id)
    const index = ids.indexOf(current)
    const next = event.key === 'ArrowRight'
      ? ids[(index + 1) % ids.length]
      : event.key === 'ArrowLeft'
        ? ids[(index - 1 + ids.length) % ids.length]
        : event.key === 'Home'
          ? ids[0]
          : event.key === 'End'
            ? ids[ids.length - 1]
            : undefined
    if (!next) return
    event.preventDefault()
    onTabChange(next)
    tabRefs.current[next]?.focus()
  }
  return (
    <div className="mx-auto grid w-full max-w-[1120px] gap-5" data-testid="team-analytics">
      <div aria-label={t('analytics.team.tabs')} className="flex gap-1 border-b border-[var(--workbench-border)]" role="tablist">
        {tabs.map((item) => (
          <button
            aria-controls={`${baseId}-panel`}
            aria-selected={tab === item.id}
            className={`min-h-11 border-b-2 px-3 text-app-body font-semibold ${tab === item.id
              ? 'border-[var(--workbench-primary-hover)] text-[var(--workbench-primary-text)]'
              : 'border-transparent text-[var(--workbench-muted)]'}`}
            data-testid={`team-analytics-tab-${item.id}`}
            id={`${baseId}-${item.id}-tab`}
            key={item.id}
            ref={(element) => {
              tabRefs.current[item.id] = element
            }}
            role="tab"
            tabIndex={tab === item.id ? 0 : -1}
            type="button"
            onClick={() => onTabChange(item.id)}
            onKeyDown={(event) => handleKeyDown(event, item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div aria-labelledby={`${baseId}-${tab}-tab`} id={`${baseId}-panel`} role="tabpanel">
        {tab === 'scorecard' ? <Scorecard {...props} /> : <SavedReports {...props} />}
      </div>
    </div>
  )
}

/**
 * The scorecard: four areas, each metric phrased as the question it answers.
 *
 * @param props - Screen props.
 * @returns The scorecard tab.
 */
function Scorecard({ hasScorecardError, isScorecardLoading, locale, onPeriodChange, onRetryScorecard, period, sections, t }: TeamAnalyticsViewProps) {
  return (
    <div className="grid gap-5" data-testid="team-scorecard">
      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="sr-only">{t('analytics.team.period')}</legend>
        {TEAM_SCORECARD_PERIODS.map((days) => (
          <label
            className={`flex min-h-11 cursor-pointer items-center rounded-md border px-3 text-app-meta font-semibold has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--workbench-focus)] ${period === days
              ? 'border-[var(--workbench-primary-hover)] bg-[var(--workbench-primary-surface)] text-[var(--workbench-text)]'
              : 'border-[var(--workbench-border)] bg-[var(--workbench-surface)] text-[var(--workbench-muted)]'}`}
            key={days}
          >
            <input
              checked={period === days}
              className="sr-only"
              name="team-scorecard-period"
              type="radio"
              onChange={() => onPeriodChange(days)}
            />
            {t('analytics.team.periodDays').replace('{days}', String(days))}
          </label>
        ))}
      </fieldset>
      {hasScorecardError ? (
        <ErrorRow onRetry={onRetryScorecard} t={t}>{t('analytics.error.load')}</ErrorRow>
      ) : null}
      {isScorecardLoading ? (
        <p aria-live="polite" className="text-app-body text-[var(--workbench-muted)]">{t('analytics.loading')}</p>
      ) : (
        <div className="grid grid-cols-2 gap-5 max-[760px]:grid-cols-1">
          {sections.map((section) => (
            <Group key={section.area} testId={`team-scorecard-${section.area}`} title={t(scorecardAreaKeys[section.area])}>
              {section.answers.map((answer) => (
                <div
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3 border-b border-[var(--workbench-border)] px-4 py-3 last:border-b-0"
                  data-testid={`team-scorecard-answer-${answer.id}`}
                  key={answer.id}
                >
                  <span className="text-app-body text-[var(--workbench-text)]">{t(answer.questionKey)}</span>
                  <span className="text-right text-app-body font-semibold tabular-nums text-[var(--workbench-text)]">
                    {answer.result
                      ? formatMetricValue(answer.result.value, answer.result.definition.unit, locale, t, answer.result.currency)
                      : t('analytics.value.unavailable')}
                    {answer.result ? (
                      <span className="block text-app-meta font-normal text-[var(--workbench-muted)]">
                        {t('analytics.team.sample').replace('{count}', String(answer.result.sampleSize))}
                      </span>
                    ) : null}
                  </span>
                  {answer.result && answer.result.warnings.length > 0 ? (
                    <p className="col-span-2 text-app-meta text-[var(--workbench-warning)]" data-testid={`team-scorecard-warning-${answer.id}`}>
                      {answer.result.warnings.map((warning) => formatAnalyticsWarning(warning, t)).join(' ')}
                    </p>
                  ) : null}
                </div>
              ))}
            </Group>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Saved reports with their metrics, scheduled delivery, and a link to their snapshots.
 *
 * @param props - Screen props.
 * @returns The saved reports tab.
 */
function SavedReports({ hasReportsError, isReportsLoading, newReportPath, onRetryReports, reportPath, reports, t }: TeamAnalyticsViewProps) {
  return (
    <div className="grid gap-3" data-testid="team-saved-reports">
      <div className="flex justify-end max-[760px]:hidden">
        <Link
          className="flex min-h-11 items-center rounded-md bg-[var(--workbench-primary)] px-4 text-app-body font-semibold text-[var(--workbench-on-primary)]"
          to={newReportPath}
        >
          {t('analytics.team.newReport')}
        </Link>
      </div>
      {hasReportsError ? <ErrorRow onRetry={onRetryReports} t={t}>{t('analytics.error.load')}</ErrorRow> : null}
      {isReportsLoading ? (
        <p aria-live="polite" className="text-app-body text-[var(--workbench-muted)]">{t('analytics.loading')}</p>
      ) : hasReportsError && reports.length === 0 ? null : (
        <Group testId="team-saved-report-list" title={t('analytics.team.tab.reports')}>
          {reports.length === 0 ? (
            <p className="px-4 py-4 text-app-body text-[var(--workbench-muted)]">{t('analytics.team.noReports')}</p>
          ) : reports.map((report) => (
            <article className="grid gap-1 border-b border-[var(--workbench-border)] px-4 py-3 last:border-b-0" data-testid="team-saved-report" key={report.id}>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <Link className="text-app-body font-semibold text-[var(--workbench-text)] underline-offset-2 hover:underline" to={reportPath(report)}>
                  {report.name}
                </Link>
                <span className="text-app-meta text-[var(--workbench-muted)]">{t(`analytics.visibility.${report.visibility}`)}</span>
              </div>
              <p className="text-app-meta text-[var(--workbench-muted)]">
                {t('analytics.team.metrics').replace('{metrics}', summarizeMetrics(report))}
              </p>
              <p className="text-app-meta text-[var(--workbench-muted)]">
                {report.schedule?.enabled
                  ? t('analytics.team.delivery').replace('{frequency}', t(`analytics.schedule.${report.schedule.frequency}`))
                  : t('analytics.team.noDelivery')}
              </p>
              <Link className="flex min-h-11 w-fit items-center text-app-meta font-semibold text-[var(--workbench-primary-text)] underline" to={reportPath(report)}>
                {t('analytics.team.openReport')}
              </Link>
            </article>
          ))}
        </Group>
      )}
    </div>
  )
}

/** Widgets named in a report summary before the rest is counted. */
const SUMMARY_METRIC_COUNT = 3

/**
 * Names a report's first metrics and counts the rest.
 *
 * @param report - Saved report.
 * @returns Text such as `Throughput, Cycle time +2`.
 */
function summarizeMetrics(report: AnalyticsReport): string {
  const names = report.widgets.slice(0, SUMMARY_METRIC_COUNT).map((widget) => widget.title).join('、')
  const rest = report.widgets.length - SUMMARY_METRIC_COUNT
  return rest > 0 ? `${names} +${rest}` : names
}

/**
 * A titled group with a bordered body, the same shape as the Home groups.
 *
 * @param props - Title, test id, and rows.
 * @returns The group section.
 */
function Group({ children, testId, title }: {
  /** Rows of the group. */
  children: ReactNode
  /** Stable test id. */
  testId: string
  /** Group title. */
  title: string
}) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="grid min-w-0 content-start gap-2" data-testid={testId}>
      <h2 className="text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>{title}</h2>
      <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
        {children}
      </div>
    </section>
  )
}

/**
 * Error with a retry button.
 *
 * @param props - Message, retry action, and messages.
 * @returns The alert row.
 */
function ErrorRow({ children, onRetry, t }: {
  /** Error message. */
  children: ReactNode
  /** Retries the failed read. */
  onRetry: () => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-danger)]"
      role="alert"
    >
      <span>{children}</span>
      <button className="min-h-11 rounded-md border border-[var(--workbench-danger-border)] px-3 text-app-meta font-semibold" type="button" onClick={onRetry}>
        {t('analytics.team.retry')}
      </button>
    </div>
  )
}
