import { useMemo, useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import { createTranslator } from '../../../shared/i18n/i18n'
import { buildMyWeek } from '../model/myWeek'
import type { MyWeekAnswerDrafts, MyWeekAnswerInput } from '../model/myWeekQuestions'
import { resolveBrowserTimeZone, type TimeWeekPeriod } from '../model/timePeriod'
import { selectIndirectTimeEntryTargets, selectTimeEntryWorkItemChoices } from '../model/timeEntryWorkItemOptions'
import { useConfirmTimeEntryCandidates } from '../mutations/useConfirmTimeEntryCandidates'
import { useSubmitMyWeek } from '../mutations/useSubmitMyWeek'
import { useTimeEntryMutations } from '../mutations/useTimeEntryMutations'
import { useWeeklyReportMutations } from '../mutations/useWeeklyReportMutations'
import type { MyWeekReads } from '../queries/useMyWeekReads'
import { useMyWeeklyReportHistory } from '../queries/useWeeklyReports'
import type { IndirectTimeEntryTargets } from './IndirectTimeEntryForm'
import type { MyWeekCandidateActions } from './MyWeekCandidates'
import { MyTimeView, type MyTimeSlots } from './MyTimeView'
import type { TimeEntryWorkItemOption } from './TimeEntryForm'
import { createTimeTrackingFormatters } from './timeTrackingText'
import { useLocalToday } from './useNow'

/** A Team of the Workspace directory, with the Projects time may be recorded on. */
export type MyTimeDirectoryTeam = {
  /** Team ID. */
  id: string
  /** Team name. */
  name: string
  /** Projects of the Team. */
  projects: ReadonlyArray<{
    /** Project ID. */
    id: string
    /** Project name. */
    name: string
  }>
}

/** Props of the member's time and weekly report page connected to the API. */
export type MyTimeContainerProps = {
  /** Session access token, or undefined while signed out. */
  accessToken: string | undefined
  /** The member's own key, or undefined while unknown. */
  memberKey: string | undefined
  /** Display locale. */
  locale: Locale
  /** Week shown. */
  week: TimeWeekPeriod
  /** Whether the week shown is the current one. */
  isCurrentWeek: boolean
  /** Reads of the week, made by the page so a session failure reaches its session handling. */
  reads: MyWeekReads
  /** Teams of the Workspace directory, for Project names and where indirect work may go. */
  teams: readonly MyTimeDirectoryTeam[]
  /** Whether the Workspace work categories are known, so indirect work can be offered. */
  hasCategories: boolean
  /**
   * Moves the week shown.
   *
   * @param weeks - Weeks to move; 0 returns to the current week.
   */
  onMoveWeek: (weeks: number) => void
  /**
   * Opens a past week as stored.
   *
   * @param weekStart - First day of the week.
   */
  onOpenWeek: (weekStart: string) => void
  /** Where the back button of a phone leads. */
  backHref: string
  /**
   * Builds the link to a Team's time management.
   *
   * @param teamId - Team ID.
   * @returns Same-origin path.
   */
  createManageHref: (teamId: string) => string
  /** Whether the week has started in the Workspace's time zone, so its answers can be submitted. */
  hasWeekStarted: boolean
  /** Answers typed for the week's Project questions, kept by the page across weeks (ADR 0140). */
  answerDrafts: MyWeekAnswerDrafts
  /**
   * Keeps the answers typed for one Project.
   *
   * @param key - Key the answers are kept under, as `answerDraftKey` builds it.
   * @param inputs - Every input of the Project after the change.
   */
  onAnswerDraftChange: (key: string, inputs: Readonly<Record<string, MyWeekAnswerInput>>) => void
  /** Parts later work adds. */
  slots?: MyTimeSlots
}

/**
 * Connects the member's week to their entries, time candidates, weekly reports, and submission
 * across Teams. A candidate the member sets aside stays hidden until the week is opened again.
 *
 * @param props - Week, reads, and navigation.
 * @returns Connected page content.
 */
export function MyTimeContainer({
  accessToken,
  answerDrafts,
  backHref,
  createManageHref,
  hasCategories,
  hasWeekStarted,
  isCurrentWeek,
  locale,
  memberKey,
  onAnswerDraftChange,
  onMoveWeek,
  onOpenWeek,
  reads,
  slots,
  teams,
  week: period,
}: MyTimeContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const formatters = useMemo(() => createTimeTrackingFormatters(locale), [locale])
  const today = useLocalToday()
  const weekStart = period.days[0] ?? ''
  const { candidates, capabilities, choiceWorkItems, otherWorkItems, rejectionReasons, reports, timesheet, workItems } = reads
  const [dismissedCandidateIds, setDismissedCandidateIds] = useState<ReadonlySet<string>>(() => new Set())
  const week = useMemo(() => timesheet.data ? buildMyWeek({
    days: period.days,
    today,
    timesheet: timesheet.data,
    workItems: workItems.data ?? [],
    otherWorkItems: otherWorkItems.data ?? [],
    reportReads: reports.data,
    ...(candidates.data ? {
      candidates: {
        ...candidates.data,
        candidates: candidates.data.candidates.filter((candidate) => !dismissedCandidateIds.has(candidate.id)),
      },
    } : {}),
  }) : undefined, [candidates.data, dismissedCandidateIds, otherWorkItems.data, period.days, reports.data, timesheet.data, today, workItems.data])
  const projectNames = useMemo(
    () => Object.fromEntries(teams.map((team) => [team.id, Object.fromEntries(team.projects.map((project) => [project.id, project.name]))])),
    [teams],
  )
  const writeScopes = capabilities.data?.capabilities
  // Only Work Items the server would accept time on are offered, so a save is never refused for access.
  const workItemOptions = useMemo(() => {
    const options: Record<string, TimeEntryWorkItemOption[]> = {}
    // Every readable Work Item is offered; the member's own stand in while that list cannot be read.
    const choices = choiceWorkItems.data ?? (choiceWorkItems.error ? workItems.data : undefined)
    if (!writeScopes || !choices) return options
    for (const team of week?.teams ?? []) {
      if (team.canRecordTime) options[team.teamId] = selectTimeEntryWorkItemChoices(choices, team.teamId, writeScopes)
    }
    return options
  }, [choiceWorkItems.data, choiceWorkItems.error, week?.teams, workItems.data, writeScopes])
  // Indirect work goes on a Project the member may write, or on the Team when it allows time without one.
  const indirectTargets = useMemo(() => {
    const targets: Record<string, IndirectTimeEntryTargets> = {}
    if (!writeScopes || !hasCategories) return targets
    for (const team of week?.teams ?? []) {
      if (!team.canRecordTime) continue
      const projects = teams.find((candidate) => candidate.id === team.teamId)?.projects ?? []
      targets[team.teamId] = selectIndirectTimeEntryTargets(projects, team.teamId, writeScopes)
    }
    return targets
  }, [hasCategories, teams, week?.teams, writeScopes])
  const entryMutations = useTimeEntryMutations(accessToken)
  const candidateMutation = useConfirmTimeEntryCandidates(accessToken)
  const reportMutations = useWeeklyReportMutations(accessToken, memberKey, weekStart)
  const submission = useSubmitMyWeek(accessToken, reportMutations)
  const candidateActions: MyWeekCandidateActions = {
    isConfirming: candidateMutation.isConfirming,
    isPaused: submission.isSubmitting,
    // The candidates' days were split in the time zone they were read in, so they are recorded in it too.
    confirm: (confirmations) => candidateMutation.confirm(candidates.data?.timeZone ?? resolveBrowserTimeZone(), confirmations),
    dismiss: (candidateId) => setDismissedCandidateIds((current) => new Set([...current, candidateId])),
  }
  const [isHistoryOpen, setHistoryOpen] = useState(false)
  const historyTeams = useMemo(
    () => (week?.teams ?? []).filter((team) => team.canRecordTime).map((team) => ({ teamId: team.teamId, name: team.name })),
    [week?.teams],
  )
  const history = useMyWeeklyReportHistory(accessToken, memberKey, historyTeams, isHistoryOpen && historyTeams.length > 0)
  const outcome = submission.outcomeFor(weekStart)

  /** Reads everything of the week again. */
  const retry = () => {
    void Promise.all([
      timesheet.mutate(),
      candidates.mutate(),
      workItems.mutate(),
      capabilities.mutate(),
      reports.mutate(),
      reads.questions.mutate(),
      otherWorkItems.mutate(),
      rejectionReasons.mutate(),
      choiceWorkItems.mutate(),
    ]).catch(() => undefined)
  }

  return (
    <MyTimeView
      answerDrafts={answerDrafts}
      backHref={backHref}
      candidateActions={candidateActions}
      createManageHref={createManageHref}
      days={period.days}
      formatters={formatters}
      hasCandidateError={Boolean(candidates.error)}
      hasFactsError={Boolean(workItems.error || otherWorkItems.error)}
      hasLookupError={Boolean(capabilities.error ?? otherWorkItems.error ?? rejectionReasons.error ?? choiceWorkItems.error)}
      hasTimeError={Boolean(timesheet.error)}
      hasWeekStarted={hasWeekStarted}
      history={{
        isOpen: isHistoryOpen,
        onToggle: () => setHistoryOpen((open) => !open),
        ...(history.data ? { weeks: history.data.weeks } : historyTeams.length === 0 && isHistoryOpen ? { weeks: [] } : {}),
        failedTeamNames: history.data?.failedTeamNames ?? [],
        hasError: Boolean(history.error),
        onRetry: () => { void history.mutate().catch(() => undefined) },
        onOpenWeek,
      }}
      indirectTargets={indirectTargets}
      isCurrentWeek={isCurrentWeek}
      isLoadingFacts={(workItems.data === undefined && !workItems.error) || reads.isLoadingOtherWorkItems}
      isSubmitting={submission.isSubmitting}
      onAnswerDraftChange={onAnswerDraftChange}
      onMoveWeek={onMoveWeek}
      onRetry={retry}
      onSaveNotes={reportMutations.saveDrafts}
      onSubmit={(plan) => submission.submit(weekStart, period, plan)}
      {...(outcome ? { outcome } : {})}
      projectNames={projectNames}
      questionReads={reads.questions.data}
      {...(rejectionReasons.data ? { rejectionReasons: rejectionReasons.data } : {})}
      {...(slots ? { slots } : {})}
      t={t}
      timeActions={entryMutations}
      today={today}
      week={week}
      workItemOptions={workItemOptions}
    />
  )
}
