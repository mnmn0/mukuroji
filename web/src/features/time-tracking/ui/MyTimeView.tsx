import type { WeeklyReportNotes } from '@mukuroji/contracts'
import { useId, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { CheckIcon, ChevronIcon } from '../../../shared/ui/icons'
import { describeMyWeekSteps, type MyWeek, type MyWeekReportReads, type MyWeekStepStatus, type MyWeekSteps, type MyWeekTeam } from '../model/myWeek'
import {
  isMyWeekReportSubmitted,
  planMyWeekSubmission,
  type MyWeekSubmissionPlan,
  type MyWeekSubmitOutcome,
  type WeeklyReportActionResult,
} from '../model/myWeekSubmission'
import type { MyWeeklyReportHistoryWeek } from '../model/myWeeklyReportHistory'
import { answerDraftKey, type MyWeekAnswerDrafts, type MyWeekAnswerInput, type MyWeekQuestionReads } from '../model/myWeekQuestions'
import type { PersonalWeeklyReportNotes } from '../model/personalWeeklyReport'
import { readIsoWeekNumber } from '../model/timePeriod'
import {
  loadSavedWeeklyReportNotes,
  planWeeklyReportNotesSave,
  readWeeklyReportNotesBase,
  reconcileWeeklyReportEditor,
  sameWeeklyReportNotes,
  sameWeeklyReportRevisions,
  type WeeklyReportEditorState,
  type WeeklyReportNotesBase,
} from '../model/weeklyReportNotesEditor'
import type { IndirectTimeEntryTargets } from './IndirectTimeEntryForm'
import { candidateMarkClass, type MyWeekCandidateActions } from './MyWeekCandidates'
import { joinNames } from './myTimeText'
import { MyWeeklyReportHistoryPanel } from './MyWeeklyReportHistoryPanel'
import { MyWeeklyReportSection, type WeeklyReportNotesStatus } from './MyWeeklyReportSection'
import { MyWeekProjectQuestions, type MyWeekQuestionGroup } from './MyWeekProjectQuestions'
import { MyWeekTimeSection, type MyWeekTimeActions } from './MyWeekTimeSection'
import { SubmittedWeeklyReport } from './SubmittedWeeklyReport'
import type { TimeEntryWorkItemOption } from './TimeEntryForm'
import { interpolate, type TimeTrackingFormatters, type TimeTrackingTranslator } from './timeTrackingText'

/**
 * How long after a submit press a notes field losing focus is taken as part of that press. A tap
 * on a phone blurs the field a few hundred milliseconds after the finger lands.
 */
const submitPressWindowMilliseconds = 1_000

/** The member's past weekly reports, read when the member opens them. */
export type MyTimeHistory = {
  /** Whether the history is shown. */
  isOpen: boolean
  /** Shows or hides the history. */
  onToggle: () => void
  /** Weeks, newest first; undefined while they load. */
  weeks?: readonly MyWeeklyReportHistoryWeek[]
  /** Teams whose history could not be read. */
  failedTeamNames: readonly string[]
  /** Whether the whole read failed. */
  hasError: boolean
  /** Reads the history again. */
  onRetry: () => void
  /**
   * Opens a past week.
   *
   * @param weekStart - First day of the week as stored.
   */
  onOpenWeek: (weekStart: string) => void
}

/** Parts later work adds to the page; each renders nothing while absent. */
export type MyTimeSlots = {
  /** Next week's expected working time. */
  nextWeekOutlook?: ReactNode
}

/** Props of the member's time and weekly report page. */
export type MyTimeViewProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date and time formatters. */
  formatters: TimeTrackingFormatters
  /** Local days of the week shown, week start day first. */
  days: readonly string[]
  /** Whether the week shown is the current one. */
  isCurrentWeek: boolean
  /** Today's local date. */
  today: string
  /** The member's week; undefined while it loads. */
  week: MyWeek | undefined
  /** Whether the member's time could not be read. */
  hasTimeError: boolean
  /** Whether Work Item names or the places time may be recorded could not be read. */
  hasLookupError: boolean
  /** Whether the member's own Work Items, which the weekly report is built from, could not be read. */
  hasFactsError: boolean
  /** Whether the member's own Work Items are still loading. */
  isLoadingFacts: boolean
  /** Whether the time candidates of the week could not be read. */
  hasCandidateError: boolean
  /** Confirming and setting aside the week's time candidates. */
  candidateActions: MyWeekCandidateActions
  /** Reads everything again. */
  onRetry: () => void
  /** Project names per Team, keyed by Team ID and then Project ID. */
  projectNames: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Questions the member's Projects ask this week, per Team; undefined while they load. */
  questionReads: MyWeekQuestionReads | undefined
  /** Whether the week has started in the Workspace's time zone, so its answers can be submitted. */
  hasWeekStarted: boolean
  /** Answers typed this week, kept by the page so they survive moving between weeks (ADR 0140). */
  answerDrafts: MyWeekAnswerDrafts
  /**
   * Keeps the answers typed for one Project.
   *
   * @param key - Key from {@link answerDraftKey}.
   * @param inputs - Every input of the Project after the change.
   */
  onAnswerDraftChange: (key: string, inputs: Readonly<Record<string, MyWeekAnswerInput>>) => void
  /** Work Items offered per Team when adding time; a Team is absent while they are unknown. */
  workItemOptions: Readonly<Record<string, readonly TimeEntryWorkItemOption[]>>
  /** Where indirect work may be recorded per Team; a Team is absent while it is unknown. */
  indirectTargets: Readonly<Record<string, IndirectTimeEntryTargets>>
  /** Latest reason an entry was sent back, keyed by entry ID. */
  rejectionReasons?: Readonly<Record<string, string>>
  /** Changes to the member's entries. */
  timeActions: MyWeekTimeActions
  /**
   * Saves the notes into Teams' drafts.
   *
   * @param targets - Teams to save into, each with the revision the save expects.
   * @param notes - Notes to save.
   * @returns The outcome.
   */
  onSaveNotes: (targets: ReadonlyArray<{ teamId: string; expectedRevision: number }>, notes: WeeklyReportNotes) => Promise<WeeklyReportActionResult>
  /**
   * Submits the week.
   *
   * @param plan - What to send.
   */
  onSubmit: (plan: MyWeekSubmissionPlan) => Promise<void>
  /** Whether the week is being submitted. */
  isSubmitting: boolean
  /** Outcome of the last submission of this week. */
  outcome?: MyWeekSubmitOutcome
  /**
   * Moves the week shown.
   *
   * @param weeks - Weeks to move; 0 returns to the current week.
   */
  onMoveWeek: (weeks: number) => void
  /** The member's past weekly reports. */
  history: MyTimeHistory
  /** Where the back button of a phone leads. */
  backHref: string
  /**
   * Builds the link to a Team's time management, for Teams the member manages.
   *
   * @param teamId - Team ID.
   * @returns Same-origin path.
   */
  createManageHref: (teamId: string) => string
  /** Parts later work adds. */
  slots?: MyTimeSlots
}

/** Notes editor of the week's weekly report, shared by every Team. */
type WeeklyReportEditor = {
  /** Notes as the member is writing them. */
  notes: PersonalWeeklyReportNotes
  /** Saved notes the edit started from. */
  base: WeeklyReportNotesBase
  /** Whether the notes differ from the saved notes the edit started from. */
  isDirty: boolean
  /** Notes saved elsewhere after the edit started, while the member has unsaved changes. */
  externalChange?: WeeklyReportNotesBase
  /**
   * Replaces the notes being written.
   *
   * @param update - Builds the next notes from the current ones.
   */
  setNotes: (update: (current: PersonalWeeklyReportNotes) => PersonalWeeklyReportNotes) => void
  /** Drops the unsaved changes and starts again from the notes saved elsewhere. */
  loadSaved: () => void
  /**
   * Remembers notes this editor is saving or submitting, so the reads they produce move the base.
   *
   * @param notes - Notes sent.
   */
  markSent: (notes: PersonalWeeklyReportNotes) => void
}

/**
 * Keeps the notes being written for the life of the week's page, reconciled with every read of
 * the Teams' stored reports.
 *
 * @param reads - Stored reports, or undefined until they are first read.
 * @returns The editor, or undefined until the reports are first read.
 */
function useWeeklyReportEditor(reads: MyWeekReportReads | undefined): WeeklyReportEditor | undefined {
  const [state, setState] = useState<WeeklyReportEditorState>()
  let current = state
  if (reads && state?.seen !== reads) {
    current = reconcileWeeklyReportEditor(state, reads)
    setState(current)
  }
  if (!current) return undefined
  const saved = readWeeklyReportNotesBase(current.known)
  return {
    notes: current.notes,
    base: current.base,
    isDirty: !sameWeeklyReportNotes(current.notes, current.base.notes),
    ...(sameWeeklyReportRevisions(saved.revisions, current.base.revisions) ? {} : { externalChange: saved }),
    setNotes: (update) => setState((previous) => previous ? { ...previous, notes: update(previous.notes) } : previous),
    loadSaved: () => setState((previous) => previous ? loadSavedWeeklyReportNotes(previous) : previous),
    markSent: (notes) => setState((previous) => previous ? { ...previous, sent: notes } : previous),
  }
}

/** Props of the steps of the week. */
type MyWeekStepperProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Status of each step. */
  steps: MyWeekSteps
  /** Time candidates still to confirm, counted on the time step. */
  candidateCount: number
}

/**
 * Shows the three steps of finishing the week and where the member stands.
 *
 * @param props - Steps.
 * @returns Step list.
 */
function MyWeekStepper({ candidateCount, steps, t }: MyWeekStepperProps) {
  const items: ReadonlyArray<{ id: string; label: string; status: MyWeekStepStatus }> = [
    { id: 'time', label: t('timeTracking.myTime.step.time'), status: steps.time },
    { id: 'report', label: t('timeTracking.myTime.step.report'), status: steps.report },
    { id: 'submit', label: t('timeTracking.myTime.step.submit'), status: steps.submit },
  ]
  return (
    <ol aria-label={t('timeTracking.myTime.steps')} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" data-testid="my-time-steps">
      {items.map((item, index) => (
        <li
          aria-current={item.status === 'current' ? 'step' : undefined}
          className="flex min-w-0 items-center gap-2"
          data-status={item.status}
          key={item.id}
        >
          {index > 0 ? <span aria-hidden="true" className="h-px w-5 bg-[var(--workbench-border-strong)] max-[600px]:w-2" /> : null}
          <span
            aria-hidden="true"
            className={`grid h-6 w-6 flex-none place-items-center rounded-full text-app-caption font-semibold ${
              item.status === 'done'
                ? 'bg-[var(--workbench-success-surface)] text-[var(--workbench-success)]'
                : item.status === 'current'
                  ? 'bg-[var(--workbench-primary)] text-[var(--workbench-on-primary)]'
                  : 'border border-[var(--workbench-border-strong)] text-[var(--workbench-muted)]'
            }`}
          >
            {item.status === 'done' ? <CheckIcon className="h-3.5 w-3.5" /> : index + 1}
          </span>
          <span className={`text-app-meta ${item.status === 'upcoming' ? 'text-[var(--workbench-muted)]' : 'font-semibold text-[var(--workbench-text)]'}`}>
            {item.label}
            {item.status === 'done' ? <span className="sr-only"> {t('timeTracking.myTime.step.done')}</span> : null}
          </span>
          {item.id === 'time' && candidateCount > 0 ? (
            // A phone counts them in its list of the day's candidates instead, so the steps stay on one line.
            <span className={`rounded-full px-2 py-0.5 text-app-caption font-semibold max-[600px]:hidden ${candidateMarkClass}`} data-testid="my-time-step-candidates">
              {interpolate(t('timeTracking.myTime.step.candidates'), { count: candidateCount })}
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  )
}

/**
 * Message of a weekly report that a Team did not take.
 *
 * @param t - Translator.
 * @param result - Outcome other than `done`.
 * @returns The message.
 */
function describeReportFailure(t: TimeTrackingTranslator, result: Exclude<WeeklyReportActionResult, 'done'>): string {
  if (result === 'conflict') return t('timeTracking.weeklyReport.conflict')
  if (result === 'limit') return t('timeTracking.weeklyReport.submissionLimit')
  return t('timeTracking.weeklyReport.submitFailed')
}

/** Props of the outcome of a submission. */
type SubmitOutcomeNoticeProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Outcome. */
  outcome: MyWeekSubmitOutcome
  /** Teams of the week, to name them. */
  teams: readonly MyWeekTeam[]
}

/**
 * Tells what a submission sent, and names each Team that did not take its part.
 *
 * @param props - Outcome and Teams.
 * @returns Notice.
 */
function SubmitOutcomeNotice({ outcome, t, teams }: SubmitOutcomeNoticeProps) {
  /**
   * Names a Team for the notice.
   *
   * @param teamId - Team ID.
   * @returns Team name, or the ID when the Team is not listed.
   */
  const name = (teamId: string) => teams.find((team) => team.teamId === teamId)?.name ?? teamId
  const done: string[] = []
  const failures: string[] = []
  if (outcome.time?.kind === 'submitted') done.push(interpolate(t('timeTracking.myTime.outcome.time'), { count: outcome.time.count }))
  if (outcome.time?.kind === 'partial') {
    failures.push(interpolate(t('timeTracking.myTime.outcome.timePartial'), { count: outcome.time.count, failed: outcome.time.failed }))
  }
  if (outcome.time?.kind === 'error') failures.push(t('timeTracking.myTime.outcome.timeError'))
  if (outcome.unconfirmedCandidates) {
    done.push(interpolate(t('timeTracking.myTime.outcome.candidatesLeft'), { count: outcome.unconfirmedCandidates }))
  }
  if (outcome.candidatesUnread) done.push(t('timeTracking.myTime.outcome.candidatesUnread'))
  const reported = outcome.reports.filter((report) => report.result === 'done').map((report) => name(report.teamId))
  if (reported.length > 0) done.push(interpolate(t('timeTracking.myTime.outcome.reports'), { teams: joinNames(t, reported) }))
  for (const report of outcome.reports) {
    if (report.result === 'done') continue
    failures.push(interpolate(t('timeTracking.myTime.outcome.reportFailed'), {
      team: name(report.teamId),
      message: describeReportFailure(t, report.result),
    }))
  }
  if (done.length === 0 && failures.length === 0) return null
  return (
    <div
      className={`grid gap-1 rounded-lg border px-4 py-3 text-app-meta ${failures.length > 0
        ? 'border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] text-[var(--workbench-danger)]'
        : 'border-[var(--workbench-success-border)] bg-[var(--workbench-success-surface)] text-[var(--workbench-success)]'}`}
      data-testid="my-time-outcome"
      role={failures.length > 0 ? 'alert' : 'status'}
    >
      {done.map((text) => <p key={text}>{text}</p>)}
      {failures.map((text) => <p className="font-semibold" key={text}>{text}</p>)}
    </div>
  )
}

/** Props of an error with a retry. */
type RetryNoticeProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** What failed. */
  text: string
  /** Reads again; no button when absent. */
  onRetry?: () => void
}

/**
 * Tells that a read failed, with a retry.
 *
 * @param props - Text and retry.
 * @returns Notice.
 */
function RetryNotice({ onRetry, t, text }: RetryNoticeProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]" role="alert">
      <span className="min-w-0 flex-1">{text}</span>
      {onRetry ? <button className="workbench-button-secondary min-h-[44px] px-3" onClick={onRetry} type="button">{t('timeTracking.myTime.retry')}</button> : null}
    </div>
  )
}

/**
 * The member's own week across Teams, finished in one go: the time, the weekly report written once
 * for every Team, and one submit that sends both.
 *
 * @param props - Week, choices, and actions.
 * @returns Page content.
 */
export function MyTimeView({
  answerDrafts,
  backHref,
  candidateActions,
  createManageHref,
  days,
  formatters,
  hasCandidateError,
  hasFactsError,
  hasLookupError,
  hasTimeError,
  hasWeekStarted,
  history,
  indirectTargets,
  isCurrentWeek,
  isLoadingFacts,
  isSubmitting,
  onAnswerDraftChange,
  onMoveWeek,
  onRetry,
  onSaveNotes,
  onSubmit,
  outcome,
  projectNames,
  questionReads,
  rejectionReasons,
  slots,
  t,
  timeActions,
  today,
  week,
  workItemOptions,
}: MyTimeViewProps) {
  const id = useId()
  const editor = useWeeklyReportEditor(week?.reportReads)
  const [notesStatus, setNotesStatus] = useState<WeeklyReportNotesStatus>('idle')
  // When a submit button that carries the notes was last pressed, in epoch milliseconds.
  const submitPressedAt = useRef(0)
  const plan = week && editor
    ? planMyWeekSubmission(week, editor.notes, editor.base.revisions, { reads: questionReads, drafts: answerDrafts, hasWeekStarted })
    : undefined
  // Without the member's Work Items or a fresh read of their time the report would be wrong, so
  // only time goes.
  const sendable = plan && (hasFactsError || hasTimeError) ? { ...plan, reports: [] } : plan
  const planTeamIds = new Set([...(sendable?.entries ?? []), ...(sendable?.reports ?? [])].map((part) => part.teamId))
  const planTeams = (week?.teams ?? []).filter((team) => planTeamIds.has(team.teamId))
  const hasSomethingToSend = sendable !== undefined && (sendable.entries.length > 0 || sendable.reports.length > 0)
  const canSubmit = hasSomethingToSend &&
    !isSubmitting &&
    // A confirmation and its refresh add drafts the plan does not hold yet.
    !candidateActions.isConfirming &&
    !isLoadingFacts &&
    notesStatus !== 'saving' &&
    editor?.externalChange === undefined &&
    // Time sent without the report it belongs to would read as a finished week.
    questionReads !== undefined &&
    (plan?.answerProblems.length ?? 0) === 0
  const isResubmit = (sendable?.reports ?? []).some((report) => report.request.expectedSubmissionCount > 0)
  const submitLabel = t(isSubmitting
    ? 'timeTracking.myTime.submitting'
    : isResubmit ? 'timeTracking.myTime.resubmit' : 'timeTracking.myTime.submit')
  // Until the questions are read, an answer the Team does not hold yet cannot be ruled out.
  const isReportSubmitted = week !== undefined && plan !== undefined && questionReads !== undefined && isMyWeekReportSubmitted(week, plan)
  const recordableTeams = (week?.teams ?? []).filter((team) => team.canRecordTime)
  // A report waits for its Team's questions, so they hold the week open until read.
  const isLoadingQuestions = recordableTeams.some((team) => questionReads?.[team.teamId] === undefined)
  // A Team whose report could not be read, or whose answers wait to be given or fixed, still
  // waits for it, so the week is not done.
  const hasReportToSubmit = (plan?.reports.length ?? 0) > 0 ||
    (plan?.unreadTeamIds.length ?? 0) > 0 ||
    (plan?.answerProblems.length ?? 0) > 0 ||
    isLoadingQuestions
  // A Team whose questions failed is named by the questions, not as a report that failed.
  const unreadTeamNames = (week?.teams ?? [])
    .filter((team) => plan?.unreadTeamIds.includes(team.teamId) && team.report?.status === 'failed')
    .map((team) => team.name)
  const questionGroups: MyWeekQuestionGroup[] = recordableTeams.flatMap((team) => {
    const read = questionReads?.[team.teamId]
    // The answers already submitted open the inputs, so they wait for the Team's report too.
    if (read?.status !== 'loaded' || team.report?.status !== 'loaded') return []
    const { submission, submissionCount } = team.report.report
    return [{ teamId: team.teamId, teamName: team.name, forms: read.forms, stored: submission?.projectAnswers ?? [], submissionCount }]
  })
  const failedQuestionTeamNames = recordableTeams
    .filter((team) => questionReads?.[team.teamId]?.status === 'failed')
    .map((team) => team.name)
  const blockedTeamNames = recordableTeams
    .filter((team) => plan?.answerProblems.some((problem) => problem.teamId === team.teamId && problem.kind === 'answer'))
    .map((team) => team.name)
  const oversizedTeamNames = recordableTeams
    .filter((team) => plan?.answerProblems.some((problem) => problem.teamId === team.teamId && problem.kind === 'too-large'))
    .map((team) => team.name)
  const notStartedTeamNames = recordableTeams
    .filter((team) => plan?.answerProblems.some((problem) => problem.teamId === team.teamId && problem.kind === 'not-started'))
    .map((team) => team.name)
  const managedTeams = (week?.teams ?? []).filter((team) => team.canManageTeam)
  // What each Team received, as stored, so the member can see it after Work Items change.
  const submittedTeams = (week?.teams ?? []).flatMap((team) => team.report?.status === 'loaded' && team.report.report.submission
    ? [{ teamId: team.teamId, name: team.name, submission: team.report.report.submission }]
    : [])
  const weekNumber = readIsoWeekNumber(days[3] ?? days[0] ?? '')
  const from = formatters.day(days[0] ?? '')
  const to = formatters.day(days.at(-1) ?? '')

  /**
   * Saves the notes into each Team whose draft differs, expecting the given revisions.
   *
   * @param revisions - Revision per Team the save expects.
   */
  const saveNotes = async (revisions: Readonly<Record<string, number>>) => {
    if (!editor || !week?.reportReads || isSubmitting) return
    const targets = planWeeklyReportNotesSave(week.reportReads, editor.notes, revisions, notesStatus === 'saving')
    if (targets.length === 0) return
    const notes = editor.notes
    editor.markSent(notes)
    setNotesStatus('saving')
    // A save asked for during another waits in the save queue and answers once both are saved.
    const result = await onSaveNotes(targets, notes)
    setNotesStatus(result === 'done' ? 'saved' : result === 'conflict' ? 'conflict' : 'failed')
  }

  /** Sends the week's pending time and each weekly report that changed. */
  const submit = async () => {
    submitPressedAt.current = 0
    if (!canSubmit || !editor || !sendable) return
    editor.markSent(editor.notes)
    setNotesStatus('idle')
    await onSubmit(sendable)
  }

  /**
   * Notes the press of a submit button that will carry the notes. The notes field loses focus
   * before the click, and saving it then would turn the button off before the click lands.
   */
  const notePressingSubmit = () => {
    submitPressedAt.current = canSubmit && (sendable?.reports.length ?? 0) > 0 ? Date.now() : 0
  }

  /** Saves the notes when the member leaves a field, unless a submit that carries them is being pressed. */
  const leaveNotes = () => {
    if (Date.now() - submitPressedAt.current < submitPressWindowMilliseconds) return
    if (editor && !editor.externalChange) void saveNotes(editor.base.revisions)
  }

  const submitButtonClass = 'workbench-button-primary min-h-[44px] px-5'

  return (
    <div className="flex min-h-full min-w-0 flex-col" data-testid="my-time">
      <header className="workbench-header flex-none px-[clamp(16px,3vw,32px)] pb-3 pt-6 max-[600px]:pt-3">
        <div className="mx-auto flex w-full max-w-[1080px] min-w-0 items-start gap-2">
          <Link
            aria-label={t('timeTracking.myTime.back')}
            className="-ml-2 grid h-[44px] w-[44px] flex-none place-items-center rounded-md text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] min-[981px]:hidden"
            to={backHref}
          >
            <ChevronIcon className="h-5 w-5 rotate-90 fill-none stroke-current stroke-2" />
          </Link>
          <div className="min-w-0 flex-1">
            <h1 className="workbench-title text-page-title" id={`${id}-title`}>{t('timeTracking.myTime.title')}</h1>
            <p className="mt-1 text-app-meta text-[var(--workbench-muted)]" data-testid="my-time-week">
              {weekNumber === undefined
                ? interpolate(t('timeTracking.myTime.weekRange'), { from, to })
                : interpolate(t('timeTracking.myTime.weekLine'), { week: weekNumber, from, to })}
            </p>
          </div>
          <div className="flex flex-none flex-wrap items-center justify-end gap-2 max-[980px]:hidden">
            <WeekButtons history={history} isCurrentWeek={isCurrentWeek} onMoveWeek={onMoveWeek} t={t} />
            {week && planTeams.length > 0 ? (
              <button
                className={submitButtonClass}
                disabled={!canSubmit}
                onClick={() => { void submit() }}
                onPointerDown={notePressingSubmit}
                type="button"
              >
                {submitLabel}
              </button>
            ) : null}
          </div>
        </div>
        <div className="mx-auto mt-2 flex w-full max-w-[1080px] flex-wrap gap-2 min-[981px]:hidden">
          <WeekButtons history={history} isCurrentWeek={isCurrentWeek} onMoveWeek={onMoveWeek} t={t} />
        </div>
      </header>

      <div className="min-w-0 flex-1 px-[clamp(16px,3vw,32px)] pb-8 pt-2">
        <div className="mx-auto grid w-full max-w-[1080px] min-w-0 content-start gap-5">
          {week ? (
            <MyWeekStepper
              candidateCount={week.candidates.items.length}
              steps={describeMyWeekSteps(week, hasReportToSubmit)}
              t={t}
            />
          ) : null}
          {history.isOpen ? (
            <MyWeeklyReportHistoryPanel
              currentWeekStart={days[0] ?? ''}
              failedTeamNames={history.failedTeamNames}
              formatters={formatters}
              hasError={history.hasError}
              onOpenWeek={history.onOpenWeek}
              onRetry={history.onRetry}
              t={t}
              {...(history.weeks ? { weeks: history.weeks } : {})}
            />
          ) : null}
          {outcome && week ? <SubmitOutcomeNotice outcome={outcome} t={t} teams={week.teams} /> : null}
          {hasTimeError ? <RetryNotice onRetry={onRetry} t={t} text={t('timeTracking.myTime.time.loadError')} /> : null}
          {hasLookupError ? <RetryNotice onRetry={onRetry} t={t} text={t('timeTracking.myTime.time.lookupError')} /> : null}
          {hasCandidateError ? <RetryNotice onRetry={onRetry} t={t} text={t('timeTracking.myTime.candidates.loadError')} /> : null}

          {!week ? (
            hasTimeError ? null : <p className="text-app-meta text-[var(--workbench-muted)]" role="status">{t('timeTracking.loading')}</p>
          ) : (
            <>
              <MyWeekTimeSection
                actions={timeActions}
                candidateActions={candidateActions}
                formatters={formatters}
                indirectTargets={indirectTargets}
                projectNames={projectNames}
                {...(rejectionReasons ? { rejectionReasons } : {})}
                submittingTeams={planTeams}
                t={t}
                today={today}
                week={week}
                workItemOptions={workItemOptions}
              />
              {week.teams.some((team) => team.canRecordTime) ? (
                <MyWeeklyReportSection
                  disabled={isSubmitting}
                  facts={week.report}
                  formatters={formatters}
                  hasExternalChange={editor?.externalChange !== undefined}
                  isDirty={editor?.isDirty ?? false}
                  isSubmitted={isReportSubmitted}
                  {...(slots?.nextWeekOutlook ? { nextWeekOutlook: slots.nextWeekOutlook } : {})}
                  notes={editor?.notes}
                  onChangeNotes={(update) => editor?.setNotes(update)}
                  onLeaveNotes={leaveNotes}
                  onLoadSaved={() => {
                    editor?.loadSaved()
                    setNotesStatus('idle')
                  }}
                  onOverwriteSaved={() => {
                    if (editor?.externalChange) void saveNotes(editor.externalChange.revisions)
                  }}
                  problems={(
                    <>
                      {hasFactsError ? <RetryNotice onRetry={onRetry} t={t} text={t('timeTracking.myTime.report.factsError')} /> : null}
                      {unreadTeamNames.length > 0 ? (
                        <RetryNotice onRetry={onRetry} t={t} text={interpolate(t('timeTracking.myTime.report.loadError'), { teams: joinNames(t, unreadTeamNames) })} />
                      ) : null}
                      {!editor || isLoadingFacts ? <p className="text-app-meta text-[var(--workbench-muted)]" role="status">{t('timeTracking.myTime.report.loading')}</p> : null}
                    </>
                  )}
                  projectQuestions={(
                    <MyWeekProjectQuestions
                      blockedTeamNames={blockedTeamNames}
                      disabled={isSubmitting}
                      drafts={answerDrafts}
                      failedTeamNames={failedQuestionTeamNames}
                      groups={questionGroups}
                      isLoading={isLoadingQuestions}
                      notStartedTeamNames={notStartedTeamNames}
                      onChange={(teamId, projectId, formVersion, submissionCount, inputs) =>
                        onAnswerDraftChange(answerDraftKey(teamId, projectId, formVersion, submissionCount), inputs)}
                      onRetry={onRetry}
                      oversizedTeamNames={oversizedTeamNames}
                      projectNames={projectNames}
                      t={t}
                    />
                  )}
                  status={notesStatus}
                  t={t}
                />
              ) : null}
              {submittedTeams.length > 0 ? (
                <section aria-label={t('timeTracking.myTime.submitted.title')} className="grid gap-2" data-testid="my-time-submitted">
                  {submittedTeams.map(({ name, submission, teamId }) => (
                    <details className="rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-4 py-2" key={teamId}>
                      <summary className="min-h-[44px] cursor-pointer content-center text-app-meta font-semibold text-[var(--workbench-text)]">
                        {interpolate(t('timeTracking.myTime.submitted.team'), { team: name })}
                      </summary>
                      <SubmittedWeeklyReport
                        formatters={formatters}
                        projectNames={projectNames[teamId] ?? {}}
                        submission={submission}
                        t={t}
                      />
                    </details>
                  ))}
                </section>
              ) : null}
              <footer className="grid gap-2 text-app-caption text-[var(--workbench-muted)]">
                <p>{t('timeTracking.myTime.footer')}</p>
                {managedTeams.length > 0 ? (
                  <p className="flex flex-wrap gap-x-4" data-testid="my-time-manage-links">
                    {managedTeams.map((team) => (
                      <Link
                        className="inline-flex min-h-[44px] items-center font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
                        key={team.teamId}
                        to={createManageHref(team.teamId)}
                      >
                        {interpolate(t('timeTracking.myTime.manage'), { team: team.name })}
                      </Link>
                    ))}
                  </p>
                ) : null}
              </footer>
            </>
          )}
        </div>
      </div>

      {week && planTeams.length > 0 ? (
        <div className="sticky bottom-0 z-10 border-t border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-4 pb-3 pt-2 min-[981px]:hidden" data-testid="my-time-submit-bar">
          <button
            className={`${submitButtonClass} w-full`}
            disabled={!canSubmit}
            onClick={() => { void submit() }}
            onPointerDown={notePressingSubmit}
            type="button"
          >
            {submitLabel}
          </button>
          <p className="mt-1 text-center text-app-caption text-[var(--workbench-muted)]">
            {interpolate(t('timeTracking.myTime.submitTeams'), { teams: joinNames(t, planTeams.map((team) => team.name)) })}
          </p>
        </div>
      ) : null}
    </div>
  )
}

/** Props of the week navigation and history buttons. */
type WeekButtonsProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Whether the week shown is the current one. */
  isCurrentWeek: boolean
  /**
   * Moves the week shown.
   *
   * @param weeks - Weeks to move; 0 returns to the current week.
   */
  onMoveWeek: (weeks: number) => void
  /** The member's past weekly reports. */
  history: MyTimeHistory
}

/**
 * Moves between weeks and opens the past submissions.
 *
 * @param props - Week and history.
 * @returns Buttons.
 */
function WeekButtons({ history, isCurrentWeek, onMoveWeek, t }: WeekButtonsProps) {
  const className = 'workbench-button-secondary min-h-[44px] px-3'
  return (
    <>
      <button className={className} onClick={() => onMoveWeek(-1)} type="button">{t('timeTracking.week.previous')}</button>
      {isCurrentWeek ? null : (
        <>
          <button className={className} onClick={() => onMoveWeek(1)} type="button">{t('timeTracking.week.next')}</button>
          <button className={className} onClick={() => onMoveWeek(0)} type="button">{t('timeTracking.week.current')}</button>
        </>
      )}
      <button aria-expanded={history.isOpen} className={className} onClick={history.onToggle} type="button">
        {t('timeTracking.myTime.history')}
      </button>
    </>
  )
}
