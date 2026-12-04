import type { TeamTimeTrackingView } from '../../../shared/routing/paths'
import type { TimeTrackingTranslator } from './timeTrackingText'

/** View of the Team time management page. */
export type TimeTrackingView = TeamTimeTrackingView

/** Props of the time tracking view switcher. */
export type TimeTrackingViewTabsProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Selected view. */
  view: TimeTrackingView
  /** Builds the link of a view, so each view has its own URL. */
  getHref: (view: TimeTrackingView) => string
  /** Opens a view without a full page load. */
  onSelect: (view: TimeTrackingView) => void
}

/**
 * Switches between the managers' weekly report status, the Team and Project weekly and monthly
 * summaries, the approval queue, the Team report, and the month close.
 *
 * @param props - Selected view and navigation.
 * @returns View links.
 */
export function TimeTrackingViewTabs({ getHref, onSelect, t, view }: TimeTrackingViewTabsProps) {
  const views: { id: TimeTrackingView; label: string }[] = [
    { id: 'team-weekly-reports', label: t('timeTracking.view.teamWeeklyReports') },
    { id: 'weekly-summary', label: t('timeTracking.view.weeklySummary') },
    { id: 'monthly-summary', label: t('timeTracking.view.monthlySummary') },
    { id: 'approvals', label: t('timeTracking.view.approvals') },
    { id: 'report', label: t('timeTracking.view.report') },
    { id: 'periods', label: t('timeTracking.view.periods') },
  ]
  return (
    <nav aria-label={t('timeTracking.view.navigation')} className="flex min-w-0 gap-1 overflow-x-auto border-b border-[var(--workbench-border)]">
      {views.map((candidate) => (
        <a
          aria-current={candidate.id === view ? 'page' : undefined}
          className={`-mb-px border-b-2 px-3 py-2 text-sm font-semibold ${candidate.id === view ? 'border-[var(--workbench-primary)] text-[var(--workbench-text)]' : 'border-transparent text-[var(--workbench-muted)] hover:text-[var(--workbench-text)]'}`}
          href={getHref(candidate.id)}
          key={candidate.id}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
            event.preventDefault()
            onSelect(candidate.id)
          }}
        >
          {candidate.label}
        </a>
      ))}
    </nav>
  )
}
