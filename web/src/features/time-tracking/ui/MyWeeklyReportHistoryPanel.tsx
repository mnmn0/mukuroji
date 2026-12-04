import { useId } from 'react'
import type { MyWeeklyReportHistoryWeek } from '../model/myWeeklyReportHistory'
import { joinNames } from './myTimeText'
import { interpolate, type TimeTrackingFormatters, type TimeTrackingTranslator } from './timeTrackingText'

/** Props of the member's past weekly reports. */
export type MyWeeklyReportHistoryPanelProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date and time formatters. */
  formatters: TimeTrackingFormatters
  /** Weeks, newest first; undefined while they load. */
  weeks?: readonly MyWeeklyReportHistoryWeek[]
  /** Teams whose history could not be read. */
  failedTeamNames: readonly string[]
  /** Whether the whole read failed. */
  hasError: boolean
  /** First day of the week shown, marked as current. */
  currentWeekStart: string
  /** Reads the history again. */
  onRetry: () => void
  /**
   * Opens a past week.
   *
   * @param weekStart - First day of the week as stored.
   */
  onOpenWeek: (weekStart: string) => void
}

/**
 * Lists the weeks the member saved or submitted a weekly report for, one row per week across
 * Teams, each opening that week.
 *
 * @param props - Weeks and navigation.
 * @returns History panel.
 */
export function MyWeeklyReportHistoryPanel({
  currentWeekStart,
  failedTeamNames,
  formatters,
  hasError,
  onOpenWeek,
  onRetry,
  t,
  weeks,
}: MyWeeklyReportHistoryPanelProps) {
  const id = useId()
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="grid min-w-0 gap-2 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] p-4"
      data-testid="my-weekly-report-history"
    >
      <h2 className="text-app-body font-semibold text-[var(--workbench-text)]" id={`${id}-title`}>{t('timeTracking.myTime.history')}</h2>
      {hasError || failedTeamNames.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-3 py-2 text-app-meta text-[var(--workbench-danger)]" role="alert">
          <span className="min-w-0 flex-1">
            {hasError
              ? t('timeTracking.weeklyReport.historyLoadError')
              : interpolate(t('timeTracking.myTime.historyLoadError'), { teams: joinNames(t, failedTeamNames) })}
          </span>
          <button className="workbench-button-secondary min-h-[44px] px-3" onClick={onRetry} type="button">{t('timeTracking.myTime.retry')}</button>
        </div>
      ) : null}
      {weeks === undefined ? (
        hasError ? null : <p className="text-app-meta text-[var(--workbench-muted)]" role="status">{t('timeTracking.loading')}</p>
      ) : weeks.length === 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]">{t('timeTracking.weeklyReport.historyEmpty')}</p>
      ) : (
        <ul className="grid min-w-0 divide-y divide-[var(--workbench-border)]">
          {weeks.map((week) => (
            <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-1" key={week.weekStart}>
              <button
                aria-current={week.weekStart === currentWeekStart ? 'true' : undefined}
                className="min-h-[44px] text-left text-app-meta font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
                onClick={() => onOpenWeek(week.weekStart)}
                type="button"
              >
                {interpolate(t('timeTracking.myTime.historyWeek'), { date: formatters.day(week.weekStart) })}
              </button>
              <span className="min-w-0 text-app-meta text-[var(--workbench-muted)]">
                {week.teams.map((team) => `${team.name} ${team.submissionCount > 0
                  ? interpolate(t('timeTracking.myTime.historyVersion'), { version: team.submissionCount })
                  : t('timeTracking.weeklyReport.historyDraft')}`).join(' · ')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
