import type { TimeEntryCandidate } from '@mukuroji/contracts'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import type { MyWeekCandidates, MyWeekRow } from '../model/myWeek'
import { formatHours, readIndirectMinutes } from '../model/timePeriod'
import type { TimeEntryCandidateConfirmation, TimeEntryCandidateConfirmResult } from '../mutations/useConfirmTimeEntryCandidates'
import { describeCandidateSources, formatHoursText } from './myTimeText'
import { describeTimeTrackingFailure, interpolate, type TimeTrackingFormatters, type TimeTrackingTranslator } from './timeTrackingText'

/** Confirming and setting aside the week's time candidates. */
export type MyWeekCandidateActions = {
  /** Whether candidates are being confirmed; every confirm waits while one runs. */
  isConfirming: boolean
  /**
   * Whether confirming waits because the week is being submitted, so a submission never misses
   * drafts that a confirmation adds while it runs.
   */
  isPaused: boolean
  /**
   * Records candidates as draft entries, each with the minutes given.
   *
   * @param confirmations - Candidates and their minutes.
   * @returns The entries recorded and the candidates that failed.
   */
  confirm: (confirmations: readonly TimeEntryCandidateConfirmation[]) => Promise<TimeEntryCandidateConfirmResult>
  /**
   * Hides a candidate until the page is opened again; nothing is stored.
   *
   * @param candidateId - Candidate ID.
   */
  dismiss: (candidateId: string) => void
}

/** Dashed amber outline that marks a candidate wherever it shows. */
export const candidateMarkClass = 'border border-dashed border-[var(--workbench-primary-hover)] bg-[var(--workbench-warning-surface)] text-[var(--workbench-warning)]'

/** Props of the editor of one candidate. */
type TimeEntryCandidateEditorProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date formatters. */
  formatters: TimeTrackingFormatters
  /** Candidate edited. */
  candidate: TimeEntryCandidate
  /** Name of the candidate's Work Item. */
  work: string
  /** Whether another confirmation runs, so this one waits. */
  disabled: boolean
  /**
   * Hours as typed, kept by the parent so the phone list and the time table, which both render
   * an editor, show and confirm the same input.
   */
  hours: string
  /**
   * Keeps the hours as typed.
   *
   * @param hours - Hours text.
   */
  onHoursChange: (hours: string) => void
  /**
   * Confirms the candidate; a rejection is shown in the editor.
   *
   * @param minutes - Minutes to record.
   */
  onConfirm: (minutes: number) => Promise<void>
  /** Hides the candidate. */
  onDismiss: () => void
  /** Closes the editor. */
  onClose: () => void
}

/**
 * Lets the member change a candidate's hours and confirm it as a draft, or set it aside.
 *
 * @param props - Candidate and actions.
 * @returns Form.
 */
export function TimeEntryCandidateEditor({ candidate, disabled, formatters, hours, onClose, onConfirm, onDismiss, onHoursChange, t, work }: TimeEntryCandidateEditorProps) {
  const id = useId()
  const [error, setError] = useState<string>()
  const [isSaving, setSaving] = useState(false)
  const day = formatters.day(candidate.date)
  const source = describeCandidateSources(t, [candidate])

  /**
   * Reads the hours and confirms the candidate.
   *
   * @param event - Form submission.
   */
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled || isSaving) return
    const minutes = readIndirectMinutes(hours)
    if (minutes === undefined) {
      setError(t('timeTracking.indirect.invalidHours'))
      return
    }
    setError(undefined)
    setSaving(true)
    try {
      await onConfirm(minutes)
    } catch (confirmError) {
      setError(describeTimeTrackingFailure(t, confirmError))
    } finally {
      setSaving(false)
    }
  }

  const quietButtonClass = 'min-h-[44px] rounded-md px-3 text-app-meta font-semibold text-[var(--workbench-muted)] hover:bg-[var(--workbench-surface-muted)] hover:text-[var(--workbench-text)] disabled:opacity-50'

  return (
    <form
      aria-label={interpolate(t('timeTracking.myTime.candidates.editor'), { work, day })}
      className="grid min-w-0 gap-3"
      data-testid="time-entry-candidate-editor"
      noValidate
      onSubmit={(event) => { void submit(event) }}
    >
      <div className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2">
        <label className="grid gap-1 text-app-meta font-semibold text-[var(--workbench-text)]" htmlFor={`${id}-hours`}>
          {t('timeTracking.indirect.hours')}
          <input
            className="workbench-input h-[44px] w-28 px-3"
            id={`${id}-hours`}
            inputMode="decimal"
            name="hours"
            onChange={(event) => onHoursChange(event.currentTarget.value)}
            required
            type="text"
            value={hours}
          />
        </label>
        <p className="min-w-0 pb-3 text-app-caption text-[var(--workbench-muted)]">
          {[day, source].filter(Boolean).join(' · ')}
        </p>
      </div>
      {error ? <p className="text-app-meta font-semibold text-[var(--workbench-danger)]" role="alert">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button className="workbench-button-secondary min-h-[44px] px-4" disabled={disabled || isSaving} type="submit">
          {t(isSaving ? 'timeTracking.myTime.candidates.confirming' : 'timeTracking.myTime.candidates.confirm')}
        </button>
        <button className={quietButtonClass} disabled={isSaving} onClick={onDismiss} type="button">{t('timeTracking.myTime.candidates.dismiss')}</button>
        <button className={quietButtonClass} disabled={isSaving} onClick={onClose} type="button">{t('timeTracking.myTime.candidates.close')}</button>
      </div>
    </form>
  )
}

/** Props of the dashed hours of a candidate in the time table. */
type CandidateCellButtonProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date formatters. */
  formatters: TimeTrackingFormatters
  /** Candidate shown. */
  candidate: TimeEntryCandidate
  /** Name of the candidate's Work Item. */
  work: string
  /** Whether the candidate's editor is open. */
  isOpen: boolean
  /** Opens or closes the editor. */
  onToggle: () => void
}

/**
 * Shows a candidate's hours in its day column as a dashed button that opens its editor.
 *
 * @param props - Candidate and toggle.
 * @returns Button.
 */
export function CandidateCellButton({ candidate, formatters, isOpen, onToggle, t, work }: CandidateCellButtonProps) {
  return (
    <button
      aria-expanded={isOpen}
      aria-label={interpolate(t('timeTracking.myTime.candidates.open'), { work, day: formatters.day(candidate.date), hours: formatHours(candidate.minutes) })}
      className={`inline-flex min-h-[32px] min-w-[48px] items-center justify-end rounded-md px-2 font-semibold tabular-nums hover:bg-[var(--workbench-primary-surface)] ${candidateMarkClass} ${isOpen ? 'border-solid' : ''}`}
      onClick={onToggle}
      type="button"
    >
      {formatHours(candidate.minutes)}
    </button>
  )
}

/** One candidate of the phone list, with the row that names its Work Item. */
type PhoneCandidate = {
  /** Candidate. */
  candidate: TimeEntryCandidate
  /** Row of the candidate's Work Item. */
  row: Extract<MyWeekRow, { kind: 'work-item' }>
}

/** Props of the candidates of one day on a phone. */
type PhoneCandidateListProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date formatters. */
  formatters: TimeTrackingFormatters
  /** Day listed. */
  day: string
  /** Today's local date. */
  today: string
  /** Candidates of the day. */
  candidates: readonly PhoneCandidate[]
  /**
   * Names a row in one line.
   *
   * @param row - Row.
   * @returns Name.
   */
  describeWork: (row: MyWeekRow) => string
  /** Candidate whose editor is open. */
  editingId: string | undefined
  /**
   * Opens or closes a candidate's editor.
   *
   * @param candidateId - Candidate ID.
   */
  onToggle: (candidateId: string) => void
  /**
   * Renders the editor of a candidate.
   *
   * @param candidate - Candidate.
   * @param work - Name of its Work Item.
   * @returns Editor.
   */
  renderEditor: (candidate: TimeEntryCandidate, work: string) => ReactNode
  /** Whether a confirmation runs. */
  isConfirming: boolean
  /** Whether confirming waits for the week's submission. */
  isPaused: boolean
  /** Confirms every candidate of the day with its own hours. */
  onConfirmAll: () => void
}

/**
 * Lists one day's candidates on a phone as large buttons that open their editor, with one button
 * that confirms them all.
 *
 * @param props - Day, candidates, and actions.
 * @returns Section.
 */
export function PhoneCandidateList({
  candidates,
  day,
  describeWork,
  editingId,
  formatters,
  isConfirming,
  isPaused,
  onConfirmAll,
  onToggle,
  renderEditor,
  t,
  today,
}: PhoneCandidateListProps) {
  const id = useId()
  const count = candidates.length
  const title = day === today
    ? interpolate(t('timeTracking.myTime.candidates.todayTitle'), { weekday: formatters.weekday(day), count })
    : interpolate(t('timeTracking.myTime.candidates.dayTitle'), { day: formatters.day(day), count })
  return (
    <section aria-labelledby={`${id}-title`} className="grid min-w-0 gap-2 min-[981px]:hidden" data-testid="my-week-candidates-phone">
      <h3 className="text-app-body font-semibold text-[var(--workbench-text)]" id={`${id}-title`}>{title}</h3>
      <ul className="grid min-w-0 divide-y divide-[var(--workbench-border)] overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
        {candidates.map(({ candidate, row }) => {
          const work = describeWork(row)
          const isOpen = editingId === candidate.id
          return (
            <li className="grid min-w-0" key={candidate.id}>
              <button
                aria-expanded={isOpen}
                className="flex min-h-[56px] w-full min-w-0 items-center gap-3 px-3 py-2 text-left hover:bg-[var(--workbench-surface-muted)]"
                onClick={() => onToggle(candidate.id)}
                type="button"
              >
                <span className="grid min-w-0 flex-1">
                  <span className="flex min-w-0 items-baseline gap-2 text-app-body font-semibold text-[var(--workbench-text)]">
                    {row.workItemKey === undefined ? null : (
                      <span className="flex-none font-mono text-app-caption text-[var(--workbench-primary-text)]">{row.workItemKey}</span>
                    )}
                    <span className="min-w-0 truncate">{row.title ?? t('timeTracking.weeklyReport.hiddenItem')}</span>
                  </span>
                  <span className="text-app-caption text-[var(--workbench-warning)]">{describeCandidateSources(t, [candidate])}</span>
                </span>
                <span className={`flex-none rounded-full px-2.5 py-1 text-app-meta font-semibold tabular-nums ${candidateMarkClass}`}>
                  {formatHoursText(t, candidate.minutes)}
                </span>
              </button>
              {isOpen ? <div className="min-w-0 border-t border-[var(--workbench-border)] bg-[var(--workbench-warning-surface)] p-3">{renderEditor(candidate, work)}</div> : null}
            </li>
          )
        })}
      </ul>
      <button className="workbench-button-secondary min-h-[44px] w-full px-4" disabled={isConfirming || isPaused} onClick={onConfirmAll} type="button">
        {isConfirming ? t('timeTracking.myTime.candidates.confirming') : interpolate(t('timeTracking.myTime.candidates.confirmDay'), { count })}
      </button>
    </section>
  )
}

/** Props of the notes under the time table about candidates. */
type CandidateLegendProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Candidates of the week. */
  candidates: MyWeekCandidates
}

/**
 * Explains the dashed candidates, and says when some of the member's actions were not read.
 *
 * @param props - Candidates.
 * @returns Notes, or nothing when there is nothing to say.
 */
export function CandidateLegend({ candidates, t }: CandidateLegendProps) {
  if (candidates.items.length === 0 && candidates.complete) return null
  return (
    <div className="grid gap-1 text-app-caption text-[var(--workbench-muted)]" data-testid="my-week-candidates-legend">
      {candidates.items.length > 0 ? (
        <p className="flex items-center gap-2">
          <span aria-hidden="true" className={`inline-block h-3 w-5 flex-none rounded-sm ${candidateMarkClass}`} />
          {t('timeTracking.myTime.candidates.legend')}
        </p>
      ) : null}
      {candidates.complete ? null : <p>{t('timeTracking.myTime.candidates.incomplete')}</p>}
    </div>
  )
}
