import { useId, type ReactNode } from 'react'
import { Link } from 'react-router'
import { createTeamIssuesPath, createWorkItemKeyPath } from '../../../shared/routing/paths'
import type { MyWeekDoneItem, MyWeekReportFacts, MyWeekReportItem } from '../model/myWeek'
import type { PersonalWeeklyReportNotes } from '../model/personalWeeklyReport'
import { formatHoursText } from './myTimeText'
import { interpolate, type TimeTrackingFormatters, type TimeTrackingTranslator } from './timeTrackingText'

/** Where saving the notes stands. */
export type WeeklyReportNotesStatus = 'idle' | 'saving' | 'saved' | 'failed' | 'conflict'

/** Props of the weekly report section of the member's week. */
export type MyWeeklyReportSectionProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date and time formatters. */
  formatters: TimeTrackingFormatters
  /** Work Items of the report across Teams. */
  facts: MyWeekReportFacts
  /** Whether every Team that takes a report holds this version already. */
  isSubmitted: boolean
  /** Notes being written; undefined while the stored reports load. */
  notes: PersonalWeeklyReportNotes | undefined
  /** Whether the notes differ from the saved notes they started from. */
  isDirty: boolean
  /** Where saving the notes stands. */
  status: WeeklyReportNotesStatus
  /** Whether notes were saved elsewhere after these started, so the member chooses which to keep. */
  hasExternalChange: boolean
  /** Whether the notes cannot be changed now, such as while the week is being submitted. */
  disabled: boolean
  /** Problems reading what the report is built from, shown above it. */
  problems?: ReactNode
  /**
   * Replaces the notes being written.
   *
   * @param update - Builds the next notes from the current ones.
   */
  onChangeNotes: (update: (current: PersonalWeeklyReportNotes) => PersonalWeeklyReportNotes) => void
  /** Saves the notes into each Team's draft after the member leaves a field. */
  onLeaveNotes: () => void
  /** Drops the notes here and loads the ones saved elsewhere. */
  onLoadSaved: () => void
  /** Saves the notes here over the ones saved elsewhere. */
  onOverwriteSaved: () => void
  /** Questions from the member's Projects; nothing is shown when absent. */
  projectQuestions?: ReactNode
  /** Next week's expected working time; nothing is shown when absent. */
  nextWeekOutlook?: ReactNode
}

/** Badge class of each kind of done Work Item. */
const progressBadgeClasses: Record<MyWeekDoneItem['progress'], string> = {
  completed: 'workbench-badge-success',
  started: 'workbench-badge-primary',
  worked: 'workbench-badge',
}

/** Props of a Work Item named in the report. */
type ReportItemLinkProps = {
  /** Item to name. */
  item: MyWeekReportItem
}

/**
 * Names a Work Item of the report by its key and title, linked to the Work Item.
 *
 * @param props - Item.
 * @returns Link.
 */
function ReportItemLink({ item }: ReportItemLinkProps) {
  return (
    <Link
      className="inline-flex min-w-0 items-baseline gap-2 text-[var(--workbench-text)] no-underline hover:underline"
      to={item.key === undefined ? createTeamIssuesPath(item.teamId, item.id) : createWorkItemKeyPath(item.key)}
    >
      {item.key === undefined ? null : <span className="flex-none font-mono text-app-caption text-[var(--workbench-primary-text)]">{item.key}</span>}
      <span className="min-w-0 break-words">{item.title}</span>
    </Link>
  )
}

/** Props of one block of the report. */
type ReportBlockProps = {
  /** Heading of the block. */
  title: string
  /** Element ID of the heading, so a field can name it. */
  titleId?: string
  /** Contents. */
  children: ReactNode
}

/**
 * One block of the weekly report: a heading and its contents.
 *
 * @param props - Heading and contents.
 * @returns Block.
 */
function ReportBlock({ children, title, titleId }: ReportBlockProps) {
  return (
    <section className="grid min-w-0 gap-2 border-t border-[var(--workbench-border)] pt-3 first:border-t-0 first:pt-0">
      <h3 className="text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>{title}</h3>
      {children}
    </section>
  )
}

/**
 * The member's weekly report of the week across Teams: what was done and comes next, read from
 * their Work Items and time, and notes on issues and the week, written once for every Team.
 *
 * @param props - Facts, notes, and actions.
 * @returns Weekly report section.
 */
export function MyWeeklyReportSection({
  disabled,
  facts,
  formatters,
  hasExternalChange,
  isDirty,
  isSubmitted,
  nextWeekOutlook,
  notes,
  onChangeNotes,
  onLeaveNotes,
  onLoadSaved,
  onOverwriteSaved,
  problems,
  projectQuestions,
  status,
  t,
}: MyWeeklyReportSectionProps) {
  const id = useId()

  /**
   * Formats a planned end date.
   *
   * @param date - Local `YYYY-MM-DD` date.
   * @returns "11/27(金) まで".
   */
  const due = (date: string) => interpolate(t('timeTracking.myTime.report.due'), { date: formatters.day(date) })

  return (
    <section aria-labelledby={`${id}-title`} className="grid min-w-0 gap-3" data-testid="my-weekly-report">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-app-preview font-semibold text-[var(--workbench-text)]" id={`${id}-title`}>{t('timeTracking.myTime.report.title')}</h2>
        <span className={isSubmitted ? 'workbench-badge-success' : 'workbench-badge'} data-testid="my-weekly-report-state">
          {t(isSubmitted ? 'timeTracking.myTime.report.state.submitted' : 'timeTracking.myTime.report.state.draft')}
        </span>
      </div>
      {problems}
      <div className="grid min-w-0 gap-4 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] p-4">
        <ReportBlock title={t('timeTracking.weeklyReport.thisWeek')}>
          {facts.done.length === 0 ? (
            <p className="text-app-meta text-[var(--workbench-muted)]">{t('timeTracking.weeklyReport.none')}</p>
          ) : (
            <ul className="grid min-w-0 gap-1.5 text-app-meta" data-testid="my-weekly-report-done">
              {facts.done.map((item) => (
                <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5" key={`${item.teamId}\u0000${item.id}`}>
                  <span className={`${progressBadgeClasses[item.progress]} px-1.5 py-0 text-app-micro`}>
                    {t(`timeTracking.myTime.report.progress.${item.progress}`)}
                  </span>
                  <ReportItemLink item={item} />
                  {item.minutes > 0 ? <span className="text-app-caption tabular-nums text-[var(--workbench-muted)]">{formatHoursText(t, item.minutes)}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </ReportBlock>

        <ReportBlock title={t('timeTracking.weeklyReport.nextWeek')}>
          {facts.next.length === 0 ? (
            <p className="text-app-meta text-[var(--workbench-muted)]">{t('timeTracking.weeklyReport.none')}</p>
          ) : (
            <ul className="grid min-w-0 gap-1.5 text-app-meta" data-testid="my-weekly-report-next">
              {facts.next.map((item) => (
                <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5" key={`${item.teamId}\u0000${item.id}`}>
                  <ReportItemLink item={item} />
                  {item.plannedEndDate === undefined ? null : <span className="text-app-caption text-[var(--workbench-muted)]">{due(item.plannedEndDate)}</span>}
                </li>
              ))}
            </ul>
          )}
        </ReportBlock>

        <ReportBlock title={t('timeTracking.weeklyReport.issuesNote')} titleId={`${id}-issues`}>
          {facts.overdue.length === 0 ? null : (
            <ul className="grid min-w-0 gap-1 text-app-meta" data-testid="my-weekly-report-overdue">
              {facts.overdue.map((item) => (
                <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5" key={`${item.teamId}\u0000${item.id}`}>
                  <span className="workbench-badge-warning px-1.5 py-0 text-app-micro">{t('timeTracking.myTime.report.overdue')}</span>
                  <ReportItemLink item={item} />
                  {item.plannedEndDate === undefined ? null : <span className="text-app-caption text-[var(--workbench-muted)]">{due(item.plannedEndDate)}</span>}
                </li>
              ))}
            </ul>
          )}
          <textarea
            aria-labelledby={`${id}-issues`}
            className="workbench-input min-h-24 w-full min-w-0 px-3 py-2"
            disabled={disabled || notes === undefined}
            maxLength={4000}
            onBlur={onLeaveNotes}
            onChange={(event) => {
              const issues = event.target.value
              onChangeNotes((current) => ({ ...current, issues }))
            }}
            value={notes?.issues ?? ''}
          />
        </ReportBlock>

        <ReportBlock title={t('timeTracking.weeklyReport.reflectionNote')} titleId={`${id}-reflection`}>
          <textarea
            aria-labelledby={`${id}-reflection`}
            className="workbench-input min-h-24 w-full min-w-0 px-3 py-2"
            disabled={disabled || notes === undefined}
            maxLength={4000}
            onBlur={onLeaveNotes}
            onChange={(event) => {
              const reflection = event.target.value
              onChangeNotes((current) => ({ ...current, reflection }))
            }}
            value={notes?.reflection ?? ''}
          />
        </ReportBlock>

        {projectQuestions}
        {nextWeekOutlook}
      </div>

      {hasExternalChange ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-2 text-app-meta text-[var(--workbench-warning)]" role="status">
          <span className="min-w-0 flex-1">{t('timeTracking.weeklyReport.externalChange')}</span>
          <button className="workbench-button-secondary min-h-[44px] px-3" disabled={disabled} onClick={onLoadSaved} type="button">
            {t('timeTracking.weeklyReport.loadSaved')}
          </button>
          <button className="workbench-button-secondary min-h-[44px] px-3" disabled={disabled} onClick={onOverwriteSaved} type="button">
            {t('timeTracking.weeklyReport.overwriteSaved')}
          </button>
        </div>
      ) : null}
      <NotesStatus isDirty={isDirty} status={status} t={t} />
    </section>
  )
}

/** Props of the notes' save status. */
type NotesStatusProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Where saving stands. */
  status: WeeklyReportNotesStatus
  /** Whether the notes differ from the saved ones. */
  isDirty: boolean
}

/**
 * Tells whether the notes are saved.
 *
 * @param props - Status.
 * @returns Status line, or nothing when there is nothing to tell.
 */
function NotesStatus({ isDirty, status, t }: NotesStatusProps) {
  if (status === 'failed' || status === 'conflict') {
    return (
      <p className="text-app-meta font-semibold text-[var(--workbench-danger)]" role="alert">
        {t(status === 'conflict' ? 'timeTracking.weeklyReport.conflict' : 'timeTracking.weeklyReport.saveFailed')}
      </p>
    )
  }
  const text = status === 'saving'
    ? t('timeTracking.myTime.report.saving')
    : isDirty ? t('timeTracking.weeklyReport.unsaved') : status === 'saved' ? t('timeTracking.weeklyReport.saved') : undefined
  return (
    <p aria-live="polite" className="min-h-5 text-app-caption text-[var(--workbench-muted)]" role="status">{text}</p>
  )
}
