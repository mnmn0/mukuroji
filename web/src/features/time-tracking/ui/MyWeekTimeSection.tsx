import type { TimeEntry, TimeEntryCandidate, WorkspaceTimeEntryCategorySettings } from '@mukuroji/contracts'
import { useId, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { hasPendingSessionDraft } from '../../../auth/useSessionDraft'
import { createTeamIssuesPath, createWorkItemKeyPath } from '../../../shared/routing/paths'
import { ChevronIcon } from '../../../shared/ui/icons'
import type { IndirectTimeEntryInput, TimeEntryDraftInput } from '../api/timeEntries'
import { chooseCandidateDay, planCandidateConfirmations, type MyWeek, type MyWeekRow, type MyWeekTeam } from '../model/myWeek'
import { createTimeEntryFormSessionDraftKey } from '../model/timeEntryFormSessionDraft'
import { formatHours, formatHoursInput } from '../model/timePeriod'
import { IndirectTimeEntryForm, type IndirectTimeEntryTargets } from './IndirectTimeEntryForm'
import {
  CandidateCellButton,
  CandidateLegend,
  candidateMarkClass,
  PhoneCandidateList,
  TimeEntryCandidateEditor,
  type MyWeekCandidateActions,
} from './MyWeekCandidates'
import { describeCandidateSources, formatHoursText, joinNames } from './myTimeText'
import { TimeEntryForm, type TimeEntryWorkItemOption } from './TimeEntryForm'
import { TimeEntryList } from './TimeEntryList'
import { useTimeEntryCategories } from './timeEntryCategoryContext'
import {
  describeSavedTimeEntry,
  describeTimeEntryCategory,
  describeTimeEntryWarnings,
  describeTimeTrackingFailure,
  interpolate,
  type TimeTrackingFormatters,
  type TimeTrackingTranslator,
} from './timeTrackingText'

/** Changes to the member's own entries, each in the entry's Team. */
export type MyWeekTimeActions = {
  /** Records time on a Work Item in a Team. */
  create: (teamId: string, input: TimeEntryDraftInput) => Promise<unknown>
  /** Records indirect work in a Team. */
  createIndirect: (teamId: string, input: IndirectTimeEntryInput) => Promise<unknown>
  /** Edits a draft or rejected entry. */
  update: (entry: TimeEntry, input: TimeEntryDraftInput) => Promise<unknown>
  /** Edits draft or rejected indirect work. */
  updateIndirect: (entry: TimeEntry, input: IndirectTimeEntryInput) => Promise<unknown>
  /** Deletes a draft or rejected entry. */
  remove: (entry: TimeEntry) => Promise<unknown>
}

/** Props of the time section of the member's week. */
export type MyWeekTimeSectionProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Date and time formatters. */
  formatters: TimeTrackingFormatters
  /** The member's week. */
  week: MyWeek
  /** Today's local date, preselected for new time inside the week. */
  today: string
  /** Project names per Team, keyed by Team ID and then Project ID. */
  projectNames: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Work Items offered per Team when adding time; a Team is absent while they are unknown. */
  workItemOptions: Readonly<Record<string, readonly TimeEntryWorkItemOption[]>>
  /** Where indirect work may be recorded per Team; a Team is absent while it is unknown. */
  indirectTargets: Readonly<Record<string, IndirectTimeEntryTargets>>
  /** Latest reason an entry was sent back, keyed by entry ID. */
  rejectionReasons?: Readonly<Record<string, string>>
  /** Changes to entries. */
  actions: MyWeekTimeActions
  /** Teams whose time the next submission sends, named under the table; nothing is named when empty. */
  submittingTeams: readonly MyWeekTeam[]
  /** Confirming and setting aside the week's time candidates. */
  candidateActions: MyWeekCandidateActions
}

/** What the section last told the member. */
type SectionMessage = {
  /** A status, or a failure read out at once. */
  tone: 'error' | 'status'
  /** The message. */
  text: string
  /** Lines under the message, such as each candidate that failed. */
  details?: string[]
}

/** A new entry being added. */
type AddingEntry = {
  /** Work Item time or indirect work. */
  kind: 'work-item' | 'indirect'
  /** Team the time is recorded in. */
  teamId: string
}

/**
 * Builds the key under which a new entry form of a Team keeps its input across an ended session.
 * It is the key the Team timesheet used, so input kept there comes back here.
 *
 * @param kind - Work Item time or indirect work.
 * @param teamId - Team the time is recorded in.
 * @returns The draft key.
 */
function sessionDraftKey(kind: AddingEntry['kind'], teamId: string): string {
  return createTimeEntryFormSessionDraftKey(kind, ['timesheet', teamId])
}

/**
 * Finds a new entry form whose input was kept when the session ended, so it opens again.
 *
 * @param teams - Teams the member records time in.
 * @returns The form to open, or undefined.
 */
function findPendingEntry(teams: readonly MyWeekTeam[]): AddingEntry | undefined {
  for (const team of teams) {
    if (hasPendingSessionDraft(sessionDraftKey('work-item', team.teamId))) return { kind: 'work-item', teamId: team.teamId }
    if (hasPendingSessionDraft(sessionDraftKey('indirect', team.teamId))) return { kind: 'indirect', teamId: team.teamId }
  }
  return undefined
}

/** Props of a row's name. */
type RowLabelProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Row to name. */
  row: MyWeekRow
  /** Project names of the row's Team, keyed by Project ID. */
  projectNames: Readonly<Record<string, string>>
}

/**
 * Names a row: a Work Item's key and title with its Project and work category, or a kind of
 * indirect work with its Team and how it was recorded.
 *
 * @param props - Row and names.
 * @returns Two lines naming the row.
 */
function RowLabel({ projectNames, row, t }: RowLabelProps) {
  const categories = useTimeEntryCategories()
  const category = row.category === undefined ? undefined : describeTimeEntryCategory(t, row.category, categories)
  if (row.kind === 'indirect') {
    return (
      <span className="grid min-w-0">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-app-body font-semibold text-[var(--workbench-text)]">
          <span className="min-w-0 break-words">{category ?? t('timeTracking.report.category.uncategorized')}</span>
          <span className="workbench-badge px-1.5 py-0 text-app-micro">{t('timeTracking.myTime.time.indirect')}</span>
        </span>
        <span className="text-app-caption text-[var(--workbench-muted)]">
          {[row.teamName, t(row.source === 'timer' ? 'timeTracking.myTime.time.source.timer' : 'timeTracking.myTime.time.source.manual')].join(' · ')}
          {row.hasRejected ? <RejectedBadge t={t} /> : null}
        </span>
      </span>
    )
  }
  const title = row.title ?? t('timeTracking.weeklyReport.hiddenItem')
  const project = row.projectId === undefined ? undefined : projectNames[row.projectId]
  const detail = [project, category].filter((part) => part !== undefined).join(' · ')
  const source = describeCandidateSources(t, row.candidates)
  return (
    <span className="grid min-w-0">
      <Link
        className="flex min-w-0 items-baseline gap-2 text-app-body font-semibold text-[var(--workbench-text)] no-underline hover:underline"
        to={row.workItemKey === undefined ? createTeamIssuesPath(row.teamId, row.workItemId) : createWorkItemKeyPath(row.workItemKey)}
      >
        {row.workItemKey === undefined ? null : (
          <span className="flex-none font-mono text-app-caption text-[var(--workbench-primary-text)]">{row.workItemKey}</span>
        )}
        <span className="min-w-0 break-words">{title}</span>
      </Link>
      {detail || row.hasRejected ? (
        <span className="text-app-caption text-[var(--workbench-muted)]">
          {detail}
          {row.hasRejected ? <RejectedBadge t={t} /> : null}
        </span>
      ) : null}
      {source ? <span className="text-app-caption text-[var(--workbench-warning)]">{source}</span> : null}
    </span>
  )
}

/**
 * Marks a row that holds time a manager sent back.
 *
 * @param props - Translator.
 * @param props.t - Translator.
 * @returns The badge.
 */
function RejectedBadge({ t }: { t: TimeTrackingTranslator }) {
  return <span className="workbench-badge-danger ml-2 px-1.5 py-0 align-middle text-app-micro">{t('timeTracking.status.rejected')}</span>
}

/**
 * Names a row in one line, for the label of its open button.
 *
 * @param t - Translator.
 * @param row - Row to name.
 * @param categories - Workspace work categories.
 * @returns The row's name.
 */
function describeRow(t: TimeTrackingTranslator, row: MyWeekRow, categories: WorkspaceTimeEntryCategorySettings): string {
  if (row.kind === 'work-item') return [row.workItemKey, row.title ?? t('timeTracking.weeklyReport.hiddenItem')].filter(Boolean).join(' ')
  return row.category === undefined ? t('timeTracking.report.category.uncategorized') : describeTimeEntryCategory(t, row.category, categories)
}

/**
 * The time of the member's week across Teams: a table of work by day on a wide screen, or day
 * totals and a list on a phone, each row opening its entries for editing; the time candidates to
 * confirm, dashed in their day on a wide screen and listed by day on a phone; adding time; and the
 * Teams the submission sends.
 *
 * @param props - Week, choices, and actions.
 * @returns Time section.
 */
export function MyWeekTimeSection({
  actions,
  candidateActions,
  formatters,
  indirectTargets,
  projectNames,
  rejectionReasons,
  submittingTeams,
  t,
  today,
  week,
  workItemOptions,
}: MyWeekTimeSectionProps) {
  const id = useId()
  const categories = useTimeEntryCategories()
  const recordableTeams = week.teams.filter((team) => team.canRecordTime)
  // A form whose input was kept when the session ended opens again so the input comes back.
  const [adding, setAdding] = useState<AddingEntry | undefined>(() => findPendingEntry(recordableTeams))
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({})
  const [message, setMessage] = useState<SectionMessage>()
  const [editingCandidateId, setEditingCandidateId] = useState<string>()
  // Hours typed per candidate, shared by the phone and table editors so a change of width keeps them.
  const [candidateHours, setCandidateHours] = useState<Readonly<Record<string, string>>>({})
  const [pickedCandidateDay, setPickedCandidateDay] = useState<string>()
  const defaultDate = week.days.includes(today) ? today : week.days[0] ?? today
  const teamsById = new Map(week.teams.map((team) => [team.teamId, team]))
  const columnCount = week.shownDays.length + 2
  const candidates = week.candidates.items
  const candidateRows = new Map(week.rows.flatMap((row) => row.kind === 'work-item'
    ? row.candidates.map((candidate): [string, typeof row] => [candidate.id, row])
    : []))
  const candidateDay = chooseCandidateDay(week.candidates, pickedCandidateDay, today)
  const candidateDays = new Set(candidates.map((candidate) => candidate.date))
  // A phone lists recorded rows under the candidates; a Work Item with only candidates has none to open.
  const recordedRows = week.rows.filter((row) => row.entries.length > 0)

  /**
   * Announces a saved entry together with the Team checks it broke.
   *
   * @param successText - Text announcing the save.
   * @param saved - Save result that may carry warnings.
   */
  const announceSaved = (successText: string, saved: unknown) => {
    setMessage({ tone: 'status', text: describeSavedTimeEntry(t, formatters, successText, saved) })
  }

  /**
   * Names a candidate's Work Item in one line.
   *
   * @param candidate - Candidate.
   * @returns Key and title of its row.
   */
  const describeCandidateWork = (candidate: TimeEntryCandidate) => {
    const row = candidateRows.get(candidate.id)
    return row ? describeRow(t, row, categories) : candidate.workItemId
  }

  /**
   * Confirms candidates with the hours typed for them, or their suggested hours when none were typed,
   * and tells how it went, naming each that failed. Nothing is confirmed while any typed hours are invalid.
   *
   * @param list - Candidates to confirm.
   */
  const confirmCandidates = async (list: readonly TimeEntryCandidate[]) => {
    if (candidateActions.isConfirming || candidateActions.isPaused || list.length === 0) return
    const plan = planCandidateConfirmations(list, candidateHours)
    if (plan.kind === 'invalid') {
      setMessage({
        tone: 'error',
        text: t('timeTracking.myTime.candidates.invalidHoursMany'),
        details: plan.candidates.map((candidate) => interpolate(t('timeTracking.myTime.candidates.failedItem'), {
          work: describeCandidateWork(candidate),
          day: formatters.day(candidate.date),
          message: t('timeTracking.indirect.invalidHours'),
        })),
      })
      return
    }
    setEditingCandidateId(undefined)
    const result = await candidateActions.confirm(plan.confirmations)
    const failedIds = new Set(result.failures.map(({ candidate }) => candidate.id))
    setCandidateHours((current) => Object.fromEntries(Object.entries(current).filter(([id]) => failedIds.has(id) || !list.some((candidate) => candidate.id === id))))
    const warnings = result.saved.map((saved) => describeTimeEntryWarnings(t, formatters, saved)).filter(Boolean)
    if (result.failures.length === 0) {
      setMessage({ tone: 'status', text: [interpolate(t('timeTracking.myTime.candidates.confirmedMany'), { count: result.saved.length }), ...warnings].join(' ') })
      return
    }
    setMessage({
      tone: 'error',
      text: interpolate(t('timeTracking.myTime.candidates.partial'), { count: result.saved.length, failed: result.failures.length }),
      details: [
        ...result.failures.map(({ candidate, error }) => interpolate(t('timeTracking.myTime.candidates.failedItem'), {
          work: describeCandidateWork(candidate),
          day: formatters.day(candidate.date),
          message: describeTimeTrackingFailure(t, error),
        })),
        ...warnings,
      ],
    })
  }

  /**
   * Confirms one candidate with the hours the member settled on; a failure stays in its editor.
   *
   * @param candidate - Candidate.
   * @param minutes - Minutes to record.
   */
  const confirmCandidate = async (candidate: TimeEntryCandidate, minutes: number) => {
    if (candidateActions.isPaused) return
    const result = await candidateActions.confirm([{ candidate, minutes }])
    const failure = result.failures[0]
    if (failure) throw failure.error
    setEditingCandidateId(undefined)
    forgetCandidateHours(candidate.id)
    announceSaved(t('timeTracking.myTime.candidates.confirmed'), result.saved[0])
  }

  /**
   * Drops the hours typed for a candidate once it is confirmed or set aside.
   *
   * @param candidateId - Candidate ID.
   */
  const forgetCandidateHours = (candidateId: string) => setCandidateHours((current) => candidateId in current
    ? Object.fromEntries(Object.entries(current).filter(([id]) => id !== candidateId))
    : current)

  /**
   * Sets a candidate aside for this view of the page.
   *
   * @param candidate - Candidate.
   */
  const dismissCandidate = (candidate: TimeEntryCandidate) => {
    setEditingCandidateId(undefined)
    forgetCandidateHours(candidate.id)
    candidateActions.dismiss(candidate.id)
    setMessage({ tone: 'status', text: t('timeTracking.myTime.candidates.dismissed') })
  }

  /**
   * Opens a candidate's editor, or closes it when it is open.
   *
   * @param candidateId - Candidate ID.
   */
  const toggleCandidate = (candidateId: string) => setEditingCandidateId((current) => current === candidateId ? undefined : candidateId)

  /**
   * Renders the editor of a candidate.
   *
   * @param candidate - Candidate.
   * @param work - Name of its Work Item.
   * @returns Editor.
   */
  const renderCandidateEditor = (candidate: TimeEntryCandidate, work: string) => (
    <TimeEntryCandidateEditor
      candidate={candidate}
      disabled={candidateActions.isConfirming || candidateActions.isPaused}
      formatters={formatters}
      hours={candidateHours[candidate.id] ?? formatHoursInput(candidate.minutes)}
      key={candidate.id}
      onClose={() => setEditingCandidateId(undefined)}
      onConfirm={(minutes) => confirmCandidate(candidate, minutes)}
      onDismiss={() => dismissCandidate(candidate)}
      onHoursChange={(hours) => setCandidateHours((current) => ({ ...current, [candidate.id]: hours }))}
      t={t}
      work={work}
    />
  )

  /**
   * Tells whether a row's entries are shown; a row with time sent back starts open.
   *
   * @param row - Row.
   * @returns Whether its entries are shown.
   */
  const isOpen = (row: MyWeekRow) => opened[row.key] ?? row.hasRejected

  /**
   * Shows or hides a row's entries.
   *
   * @param row - Row.
   */
  const toggle = (row: MyWeekRow) => setOpened((current) => ({ ...current, [row.key]: !isOpen(row) }))

  /**
   * Lists a row's entries with the changes its Team allows.
   *
   * @param row - Row whose entries are listed.
   * @returns Entry list.
   */
  const renderEntries = (row: MyWeekRow) => {
    const canEdit = teamsById.get(row.teamId)?.canRecordTime === true
    const targets = indirectTargets[row.teamId]
    // The task of an entry can be corrected to another the member may write; a task no longer
    // offered stays fixed, so an edit never drops it silently.
    const choices = workItemOptions[row.teamId]
    const canChangeWorkItem = canEdit && choices !== undefined && row.kind === 'work-item' &&
      choices.some((choice) => choice.id === row.workItemId)
    return (
      <TimeEntryList
        entries={row.entries}
        formatters={formatters}
        {...(targets ? { indirectTargets: targets } : {})}
        {...(canChangeWorkItem ? { workItemOptions: choices } : {})}
        {...(canEdit ? {
          onDelete: async (entry: TimeEntry) => {
            await actions.remove(entry)
            setMessage({ tone: 'status', text: t('timeTracking.entry.deleted') })
          },
          onUpdate: async (entry: TimeEntry, input: TimeEntryDraftInput) => {
            announceSaved(t('timeTracking.entry.updated'), await actions.update(entry, input))
          },
          onUpdateIndirect: async (entry: TimeEntry, input: IndirectTimeEntryInput) => {
            announceSaved(t('timeTracking.entry.updated'), await actions.updateIndirect(entry, input))
          },
        } : {})}
        {...(rejectionReasons ? { rejectionReasons } : {})}
        showDate
        t={t}
      />
    )
  }

  /**
   * Renders the open button of a row.
   *
   * @param row - Row.
   * @returns Button that shows or hides the row's entries.
   */
  const renderToggle = (row: MyWeekRow) => (
    <button
      aria-expanded={isOpen(row)}
      aria-label={interpolate(t('timeTracking.myTime.time.showEntries'), { work: describeRow(t, row, categories) })}
      className="grid h-[44px] w-[44px] flex-none place-items-center rounded-md text-[var(--workbench-muted)] hover:bg-[var(--workbench-surface-muted)] hover:text-[var(--workbench-text)]"
      onClick={() => toggle(row)}
      type="button"
    >
      <ChevronIcon className={`h-4 w-4 fill-none stroke-current stroke-2 transition ${isOpen(row) ? '' : '-rotate-90'}`} />
    </button>
  )

  const addingTeam = adding ? teamsById.get(adding.teamId) : undefined
  const addingTargets = adding ? indirectTargets[adding.teamId] : undefined
  const addingOptions = adding ? workItemOptions[adding.teamId] : undefined
  // Every Team learns its choices from the same reads, so one known Team means all are known.
  const knowsWorkItems = recordableTeams.some((team) => workItemOptions[team.teamId] !== undefined)
  const knowsIndirectTargets = recordableTeams.some((team) => indirectTargets[team.teamId] !== undefined)

  return (
    <section aria-labelledby={`${id}-title`} className="grid min-w-0 gap-3" data-testid="my-week-time">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-app-preview font-semibold text-[var(--workbench-text)]" id={`${id}-title`}>{t('timeTracking.myTime.time.title')}</h2>
        {week.timeState === 'empty' ? null : (
          <span
            className={week.timeState === 'rejected' ? 'workbench-badge-danger' : week.timeState === 'submitted' ? 'workbench-badge-success' : 'workbench-badge'}
            data-testid="my-week-time-state"
          >
            {t(`timeTracking.myTime.time.state.${week.timeState}`)}
          </span>
        )}
        <span className="ml-auto text-app-body font-semibold tabular-nums text-[var(--workbench-text)]" data-testid="my-week-total">
          {formatHoursText(t, week.totalMinutes)}
        </span>
      </div>

      {candidates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3 max-[980px]:hidden" data-testid="my-week-candidates">
          <button
            className="workbench-button-secondary min-h-[44px] px-4"
            disabled={candidateActions.isConfirming || candidateActions.isPaused}
            onClick={() => { void confirmCandidates(candidates) }}
            type="button"
          >
            {candidateActions.isConfirming
              ? t('timeTracking.myTime.candidates.confirming')
              : interpolate(t('timeTracking.myTime.candidates.confirmAll'), { count: candidates.length })}
          </button>
        </div>
      ) : null}

      <div aria-live="polite" role="status">
        {message?.tone === 'status' ? <p className="text-app-meta text-[var(--workbench-muted)]">{message.text}</p> : null}
      </div>
      {message?.tone === 'error' ? (
        <div className="grid gap-1 text-app-meta text-[var(--workbench-danger)]" role="alert">
          <p className="font-semibold">{message.text}</p>
          {message.details?.map((detail) => <p key={detail}>{detail}</p>)}
        </div>
      ) : null}

      {week.rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-[var(--workbench-border)] px-4 py-6 text-center text-app-meta text-[var(--workbench-muted)]">
          {t('timeTracking.myTime.time.empty')}
        </p>
      ) : (
        <>
          <ul aria-label={t('timeTracking.myTime.time.days')} className="grid grid-cols-5 gap-1.5 min-[981px]:hidden" data-testid="my-week-day-chips">
            {week.shownDays.map((day) => {
              const content = (
                <>
                  <span className="text-app-micro text-[var(--workbench-muted)]">{formatters.day(day)}</span>
                  <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-text)]">{formatHours(week.minutesByDay[day] ?? 0)}</span>
                </>
              )
              const chipClass = 'grid min-h-[44px] w-full content-center justify-items-center rounded-lg px-1 py-1.5'
              return (
                <li className="grid min-w-0" key={day}>
                  {candidateDays.has(day) ? (
                    // A day with candidates lists them below when pressed.
                    <button
                      aria-pressed={day === candidateDay}
                      className={`${chipClass} ${candidateMarkClass} ${day === candidateDay ? 'bg-[var(--workbench-primary-surface)]' : ''}`}
                      onClick={() => setPickedCandidateDay(day)}
                      type="button"
                    >
                      {content}
                      <span className="text-app-micro font-semibold">{t('timeTracking.myTime.candidates.dayChip')}</span>
                    </button>
                  ) : (
                    <div className={`${chipClass} border ${day === today ? 'border-[var(--workbench-primary-border)] bg-[var(--workbench-primary-surface)]' : 'border-[var(--workbench-border)] bg-[var(--workbench-surface)]'}`}>
                      {content}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>

          {candidateDay === undefined ? null : (
            <PhoneCandidateList
              candidates={candidates.flatMap((candidate) => {
                const row = candidateRows.get(candidate.id)
                return row && candidate.date === candidateDay ? [{ candidate, row }] : []
              })}
              day={candidateDay}
              describeWork={(row) => describeRow(t, row, categories)}
              editingId={editingCandidateId}
              formatters={formatters}
              isConfirming={candidateActions.isConfirming}
              isPaused={candidateActions.isPaused}
              onConfirmAll={() => { void confirmCandidates(candidates.filter((candidate) => candidate.date === candidateDay)) }}
              onToggle={toggleCandidate}
              renderEditor={renderCandidateEditor}
              t={t}
              today={today}
            />
          )}

          {recordedRows.length === 0 ? null : (
            <ul className="grid min-w-0 divide-y divide-[var(--workbench-border)] overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] min-[981px]:hidden" data-testid="my-week-time-list">
              {recordedRows.map((row) => (
                <li className="grid min-w-0" key={row.key}>
                  <div className="flex min-w-0 items-center gap-2 py-1.5 pl-3 pr-1">
                    <div className="min-w-0 flex-1">
                      <RowLabel projectNames={projectNames[row.teamId] ?? {}} row={row} t={t} />
                    </div>
                    <span className="flex-none text-app-body font-semibold tabular-nums text-[var(--workbench-text)]">{formatHours(row.totalMinutes)}</span>
                    {renderToggle(row)}
                  </div>
                  {isOpen(row) ? <div className="min-w-0 border-t border-[var(--workbench-border)] p-3">{renderEntries(row)}</div> : null}
                </li>
              ))}
            </ul>
          )}

          <div className="min-w-0 overflow-x-auto rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] max-[980px]:hidden">
            <table className="w-full border-collapse text-app-meta" data-testid="my-week-time-table">
              <caption className="sr-only">{t('timeTracking.myTime.time.caption')}</caption>
              <thead>
                <tr className="bg-[var(--workbench-surface-muted)] text-left text-app-caption font-semibold text-[var(--workbench-muted)]">
                  <th className="px-3 py-2" scope="col">{t('timeTracking.myTime.time.work')}</th>
                  {week.shownDays.map((day) => (
                    <th className={`w-[72px] px-2 py-2 text-right ${day === today ? 'text-[var(--workbench-primary-text)]' : ''}`} key={day} scope="col">
                      {formatters.day(day)}
                    </th>
                  ))}
                  <th className="w-[80px] px-3 py-2 text-right" scope="col">{t('timeTracking.myTime.time.total')}</th>
                </tr>
              </thead>
              <tbody>
                {week.rows.map((row) => {
                  const editing = row.kind === 'work-item' ? row.candidates.find((candidate) => candidate.id === editingCandidateId) : undefined
                  return (
                    <MyWeekTableRow
                      columnCount={columnCount}
                      {...(editing ? { editor: renderCandidateEditor(editing, describeRow(t, row, categories)) } : {})}
                      entries={isOpen(row) ? renderEntries(row) : undefined}
                      key={row.key}
                      label={<RowLabel projectNames={projectNames[row.teamId] ?? {}} row={row} t={t} />}
                      renderCandidate={(candidate) => (
                        <CandidateCellButton
                          candidate={candidate}
                          formatters={formatters}
                          isOpen={candidate.id === editingCandidateId}
                          onToggle={() => toggleCandidate(candidate.id)}
                          t={t}
                          work={describeRow(t, row, categories)}
                        />
                      )}
                      row={row}
                      shownDays={week.shownDays}
                      // A Work Item with only candidates has no entries to open.
                      toggle={row.entries.length > 0 ? renderToggle(row) : <span aria-hidden="true" className="w-[44px] flex-none" />}
                    />
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="border-t border-[var(--workbench-border-strong)] bg-[var(--workbench-surface-muted)] font-semibold text-[var(--workbench-text)]">
                  <th className="px-3 py-2 text-left" scope="row">{t('timeTracking.myTime.time.total')}</th>
                  {week.shownDays.map((day) => (
                    <td className="px-2 py-2 text-right tabular-nums" key={day}>{formatHours(week.minutesByDay[day] ?? 0)}</td>
                  ))}
                  <td className="px-3 py-2 text-right tabular-nums">{formatHours(week.totalMinutes)}</td>
                </tr>
                {candidates.length > 0 ? (
                  <tr className="bg-[var(--workbench-surface-muted)] text-[var(--workbench-warning)]" data-testid="my-week-candidate-totals">
                    <th className="px-3 pb-2 text-left font-semibold" scope="row">{t('timeTracking.myTime.candidates.total')}</th>
                    {week.shownDays.map((day) => (
                      <td className="px-2 pb-2 text-right tabular-nums" key={day}>
                        {week.candidates.minutesByDay[day] ? formatHours(week.candidates.minutesByDay[day]) : null}
                      </td>
                    ))}
                    <td className="px-3 pb-2 text-right font-semibold tabular-nums">{formatHours(week.candidates.totalMinutes)}</td>
                  </tr>
                ) : null}
              </tfoot>
            </table>
          </div>
        </>
      )}
      {/* Outside the table, so a read cut short still warns on a week without rows. */}
      <CandidateLegend candidates={week.candidates} t={t} />

      {recordableTeams.length === 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]">{t('timeTracking.myTime.time.noRecordableTeam')}</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            className="workbench-button-secondary min-h-[44px] px-4"
            disabled={adding !== undefined || !knowsIndirectTargets}
            onClick={() => setAdding({ kind: 'indirect', teamId: recordableTeams[0]?.teamId ?? '' })}
            type="button"
          >
            {t('timeTracking.indirect.add')}
          </button>
          <button
            className="workbench-button-secondary min-h-[44px] px-4"
            disabled={adding !== undefined || !knowsWorkItems}
            onClick={() => setAdding({ kind: 'work-item', teamId: recordableTeams[0]?.teamId ?? '' })}
            type="button"
          >
            {t('timeTracking.myTime.time.addWorkItem')}
          </button>
        </div>
      )}

      {adding && addingTeam ? (
        <div className="grid min-w-0 gap-3" data-testid="my-week-add-entry">
          {recordableTeams.length > 1 ? (
            <label className="grid max-w-[320px] gap-1 text-app-meta font-semibold text-[var(--workbench-text)]">
              {t('timeTracking.myTime.time.team')}
              <select
                className="workbench-input min-h-[44px] px-3"
                onChange={(event) => setAdding({ kind: adding.kind, teamId: event.target.value })}
                value={adding.teamId}
              >
                {recordableTeams.map((team) => <option key={team.teamId} value={team.teamId}>{team.name}</option>)}
              </select>
            </label>
          ) : null}
          {adding.kind === 'work-item' ? (
            !addingOptions ? (
              // Input kept from an ended session waits for the choices, but the member can still leave.
              <EmptyChoice onCancel={() => setAdding(undefined)} t={t} text={t('timeTracking.myTime.time.workItemsPending')} />
            ) : addingOptions.length === 0 ? (
              <EmptyChoice onCancel={() => setAdding(undefined)} t={t} text={t('timeTracking.myTime.time.noWorkItems')} />
            ) : (
              <TimeEntryForm
                defaultDate={defaultDate}
                key={`work-item:${adding.teamId}`}
                onCancel={() => setAdding(undefined)}
                onSave={async (input) => {
                  const form = adding
                  const saved = await actions.create(form.teamId, input)
                  // The member may have moved to another Team's form while this one saved; that form stays.
                  setAdding((current) => current === form ? undefined : current)
                  announceSaved(t('timeTracking.entry.created'), saved)
                }}
                sessionDraftKey={sessionDraftKey('work-item', adding.teamId)}
                t={t}
                workItemOptions={addingOptions}
              />
            )
          ) : !addingTargets ? (
            // Input kept from an ended session waits for the targets, but the member can still leave.
            <EmptyChoice onCancel={() => setAdding(undefined)} t={t} text={t('timeTracking.indirect.targetsPending')} />
          ) : !addingTargets.allowNoProject && addingTargets.projects.length === 0 ? (
            <EmptyChoice onCancel={() => setAdding(undefined)} t={t} text={t('timeTracking.myTime.time.noIndirectTargets')} />
          ) : (
            <IndirectTimeEntryForm
              defaultDate={defaultDate}
              key={`indirect:${adding.teamId}`}
              onCancel={() => setAdding(undefined)}
              onSave={async (input) => {
                const form = adding
                const saved = await actions.createIndirect(form.teamId, input)
                // The member may have moved to another Team's form while this one saved; that form stays.
                setAdding((current) => current === form ? undefined : current)
                announceSaved(t('timeTracking.entry.created'), saved)
              }}
              sessionDraftKey={sessionDraftKey('indirect', adding.teamId)}
              t={t}
              targets={addingTargets}
            />
          )}
        </div>
      ) : null}

      {submittingTeams.length > 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="my-week-time-summary">
          {interpolate(t('timeTracking.myTime.time.summary'), {
            teams: joinNames(t, submittingTeams.map((team) => interpolate(t('timeTracking.myTime.time.teamHours'), {
              team: team.name,
              hours: formatHours(team.totalMinutes),
            }))),
          })}
        </p>
      ) : null}
    </section>
  )
}

/** Props of one row of the time table. */
type MyWeekTableRowProps = {
  /** Row shown. */
  row: MyWeekRow
  /** Days shown as columns. */
  shownDays: readonly string[]
  /** Number of columns, for the entries spanning the row. */
  columnCount: number
  /** Name of the row. */
  label: ReactNode
  /** Button that shows or hides the entries. */
  toggle: ReactNode
  /** Entries shown under the row; absent while hidden. */
  entries?: ReactNode
  /** Editor of one of the row's candidates; absent while none is open. */
  editor?: ReactNode
  /**
   * Renders a candidate in its day column.
   *
   * @param candidate - Candidate of a day without time.
   * @returns Cell content.
   */
  renderCandidate: (candidate: TimeEntryCandidate) => ReactNode
}

/**
 * Renders one row of the time table, with its candidates in their days, and its entries or a
 * candidate's editor under it when shown.
 *
 * @param props - Row, columns, and contents.
 * @returns Table rows.
 */
function MyWeekTableRow({ columnCount, editor, entries, label, renderCandidate, row, shownDays, toggle }: MyWeekTableRowProps) {
  return (
    <>
      <tr className="border-t border-[var(--workbench-border)] align-middle">
        <th className="py-1 pl-1 pr-3 text-left font-normal" scope="row">
          <div className="flex min-w-0 items-center gap-1">
            {toggle}
            <div className="min-w-0 flex-1">{label}</div>
          </div>
        </th>
        {shownDays.map((day) => {
          const candidate = row.minutesByDay[day] || row.kind !== 'work-item' ? undefined : row.candidates.find((item) => item.date === day)
          return (
            <td className="px-2 py-1 text-right tabular-nums text-[var(--workbench-text)]" key={day}>
              {row.minutesByDay[day]
                ? formatHours(row.minutesByDay[day])
                : candidate ? renderCandidate(candidate) : <span className="text-[var(--workbench-muted-soft)]">–</span>}
            </td>
          )
        })}
        <td className="px-3 py-1 text-right font-semibold tabular-nums text-[var(--workbench-text)]">
          {row.totalMinutes > 0 ? formatHours(row.totalMinutes) : <span className="font-normal text-[var(--workbench-muted-soft)]">–</span>}
        </td>
      </tr>
      {editor ? (
        <tr className="bg-[var(--workbench-warning-surface)]">
          <td className="px-3 py-3" colSpan={columnCount}>{editor}</td>
        </tr>
      ) : null}
      {entries ? (
        <tr className="bg-[var(--workbench-surface-muted)]">
          <td className="px-3 py-3" colSpan={columnCount}>{entries}</td>
        </tr>
      ) : null}
    </>
  )
}

/** Props of a choice that has nothing to offer. */
type EmptyChoiceProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Why nothing is offered. */
  text: string
  /** Closes the choice. */
  onCancel: () => void
}

/**
 * Tells why nothing can be added, with a way out.
 *
 * @param props - Text and close action.
 * @returns Notice.
 */
function EmptyChoice({ onCancel, t, text }: EmptyChoiceProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] p-3">
      <p className="min-w-0 flex-1 text-app-meta text-[var(--workbench-muted)]" role="status">{text}</p>
      <button className="workbench-button-secondary min-h-[44px] px-4" onClick={onCancel} type="button">
        {t('timeTracking.form.cancel')}
      </button>
    </div>
  )
}
