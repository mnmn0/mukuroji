import {
  WEEKLY_REPORT_MAX_PROJECT_ANSWERS,
  WEEKLY_REPORT_MAX_PROJECT_ANSWERS_BYTES,
  type MyTimesheetSubmitEntry,
  type SubmitWeeklyReportRequest,
  type WeeklyReportItemView,
  type WeeklyReportProjectAnswersInput,
  type WeeklyReportSubmission,
} from '@mukuroji/contracts'
import type { MyWeek } from './myWeek'
import { checkMyWeekAnswers, measureStoredProjectAnswers, sameProjectAnswers, type MyWeekAnswerDrafts, type MyWeekQuestionReads } from './myWeekQuestions'
import {
  toSubmitWeeklyReportRequest,
  type PersonalWeeklyReport,
  type PersonalWeeklyReportItem,
  type PersonalWeeklyReportNotes,
} from './personalWeeklyReport'

/** One Team's weekly report to submit. */
export type MyWeekReportSubmission = {
  /** Team the report goes to. */
  teamId: string
  /** Submission body. */
  request: SubmitWeeklyReportRequest
}

/** What one press of submit sends: the week's pending time, and each weekly report that changed. */
export type MyWeekSubmissionPlan = {
  /** Draft and rejected entries of the Teams the member records time in, at the revision shown. */
  entries: MyTimesheetSubmitEntry[]
  /** Weekly reports that differ from the version their Team holds, or that the Team has none of. */
  reports: MyWeekReportSubmission[]
  /** Teams whose stored report could not be read, so their report waits for a successful read. */
  unreadTeamIds: string[]
  /**
   * Time candidates not confirmed yet, which the press leaves out; undefined when the candidates
   * could not be read, so how many wait is not known.
   */
  unconfirmedCandidates: number | undefined
  /** Projects whose answers are missing or do not fit their questions; their Team's report waits. */
  answerProblems: Array<{
    /**
     * What holds the report: `answer` for one Project's answers to give or fix, `too-large` for
     * the Team's answers together being more than one report holds, and `not-started` for answers
     * to a week that has not started in the Workspace yet.
     */
    kind: 'answer' | 'too-large' | 'not-started'
    /** Team of the Project. */
    teamId: string
    /** Project whose answers need fixing; set only for the `answer` kind. */
    projectId?: string
    /** Problem, from the shared contract check. */
    message: string
  }>
}

/** The questions of the week and the answers typed so far, sent with each Team's report. */
export type MyWeekQuestionsInput = {
  /** Questions per Team; undefined while they load. */
  reads: MyWeekQuestionReads | undefined
  /** Answers as typed. */
  drafts: MyWeekAnswerDrafts
  /**
   * Whether the week has started in the Workspace's time zone. The server takes answers only once
   * their week's questions can no longer change; absent counts as started.
   */
  hasWeekStarted?: boolean
}

/** Outcome of submitting a weekly report to one Team. */
export type WeeklyReportActionResult = 'done' | 'conflict' | 'limit' | 'failed'

/** Outcome of submitting the week's time. */
export type MyWeekTimeSubmitResult =
  | {
      /** Every entry was submitted. */
      kind: 'submitted'
      /** Entries submitted. */
      count: number
    }
  | {
      /** Some entries were submitted. */
      kind: 'partial'
      /** Entries submitted. */
      count: number
      /** Entries that need another try. */
      failed: number
    }
  | {
      /** Nothing could be submitted. */
      kind: 'error'
    }

/** Outcome of one press of submit, kept with the week it was for. */
export type MyWeekSubmitOutcome = {
  /** First day of the submitted week. */
  weekStart: string
  /** Outcome of the time; absent when no entry was pending. */
  time?: MyWeekTimeSubmitResult
  /** Outcome of each weekly report sent, in Team order. */
  reports: Array<{
    /** Team the report went to. */
    teamId: string
    /** Outcome. */
    result: WeeklyReportActionResult
  }>
  /** Time candidates left unconfirmed at the press, so not submitted; absent when there were none. */
  unconfirmedCandidates?: number
  /** Set when the candidates could not be read at the press, so unconfirmed ones may be left. */
  candidatesUnread?: true
}

/**
 * Plans one press of submit from what the week holds now, so pressing it again after a partial
 * failure sends only what is still missing: entries still pending, and weekly reports whose
 * Team does not hold this content yet. Time candidates are not time yet, so they are only counted.
 *
 * @param week - The member's week.
 * @param notes - Notes as the member wrote them.
 * @param revisions - Saved draft revision the notes were edited from, per Team.
 * @param questions - Project questions and answers; without it, reports carry no answers.
 * @returns What to send.
 */
export function planMyWeekSubmission(
  week: MyWeek,
  notes: PersonalWeeklyReportNotes,
  revisions: Readonly<Record<string, number>>,
  questions?: MyWeekQuestionsInput,
): MyWeekSubmissionPlan {
  const plan: MyWeekSubmissionPlan = {
    entries: [],
    reports: [],
    unreadTeamIds: [],
    unconfirmedCandidates: week.candidates.loaded ? week.candidates.items.length : undefined,
    answerProblems: [],
  }
  for (const team of week.teams) {
    if (!team.canRecordTime) continue
    plan.entries.push(...team.pendingEntries.map((entry) => ({
      teamId: team.teamId,
      entryId: entry.id,
      expectedRevision: entry.revision,
    })))
    if (team.report?.status !== 'loaded') {
      if (team.report?.status === 'failed') plan.unreadTeamIds.push(team.teamId)
      continue
    }
    const stored = team.report.report
    const base = toSubmitWeeklyReportRequest(team.facts, notes, {
      timeIsPartial: false,
      expectedSubmissionCount: stored.submissionCount,
      expectedRevision: revisions[team.teamId] ?? stored.draft?.revision ?? 0,
    })
    let request: SubmitWeeklyReportRequest = base
    let askedProjectIds: ReadonlySet<string> | undefined
    if (questions) {
      const read = questions.reads?.[team.teamId]
      // A report sent before its questions are known would leave them unanswered.
      if (read?.status !== 'loaded') {
        if (read?.status === 'failed') plan.unreadTeamIds.push(team.teamId)
        continue
      }
      askedProjectIds = new Set(read.forms.map((form) => form.projectId))
      const projectAnswers: WeeklyReportProjectAnswersInput[] = []
      let ready = true
      for (const form of read.forms) {
        const check = checkMyWeekAnswers(team.teamId, form, questions.drafts, stored.submission?.projectAnswers, stored.submissionCount)
        if (!check.ok) {
          plan.answerProblems.push({ kind: 'answer', teamId: team.teamId, projectId: form.projectId, message: check.message })
          ready = false
        } else if (check.input) {
          projectAnswers.push(check.input)
        }
      }
      if (!ready) continue
      // The server takes answers only once their week has started in the Workspace.
      if (projectAnswers.length > 0 && questions.hasWeekStarted === false) {
        plan.answerProblems.push({ kind: 'not-started', teamId: team.teamId, message: 'Project questions can be answered once their week has started.' })
        continue
      }
      // The server refuses a report that answers too many Projects at once.
      if (projectAnswers.length > WEEKLY_REPORT_MAX_PROJECT_ANSWERS) {
        plan.answerProblems.push({ kind: 'too-large', teamId: team.teamId, message: `At most ${WEEKLY_REPORT_MAX_PROJECT_ANSWERS} Projects may be answered in one report.` })
        continue
      }
      // The server stores the questions with the answers and refuses a report whose whole is too large.
      if (measureStoredProjectAnswers(read.forms, projectAnswers) > WEEKLY_REPORT_MAX_PROJECT_ANSWERS_BYTES) {
        plan.answerProblems.push({ kind: 'too-large', teamId: team.teamId, message: `The answers with their questions may take at most ${WEEKLY_REPORT_MAX_PROJECT_ANSWERS_BYTES} bytes.` })
        continue
      }
      request = { ...base, projectAnswers }
    }
    if (stored.submission && sameSubmissionContent(stored.submission, request, team.facts, askedProjectIds)) continue
    plan.reports.push({ teamId: team.teamId, request })
  }
  return plan
}

/**
 * Serializes a Work Item row so stored and requested rows compare by value, in any order. A row
 * the reader may no longer read never matches a requested one.
 *
 * @param row - Requested or stored row.
 * @returns Comparable text.
 */
function rowText(row: { workItemId: string; minutes: number } | WeeklyReportItemView): string {
  return 'hidden' in row && row.hidden ? `hidden:${row.minutes}` : `${'workItemId' in row ? row.workItemId : ''}:${row.minutes}`
}

/**
 * Serializes a list of rows, ignoring their order.
 *
 * @param rows - Rows.
 * @returns Comparable text.
 */
function rowsText(rows: ReadonlyArray<{ workItemId: string; minutes: number } | WeeklyReportItemView>): string {
  return rows.map(rowText).sort().join(',')
}

/**
 * Serializes a section row with the Work Item facts the Team keeps at submission, so a corrected
 * title, key, or planned end date counts as a change. A row the reader may no longer read never
 * matches a shown one.
 *
 * @param row - Stored row, or a row the member sees now.
 * @returns Comparable text.
 */
function sectionRowText(row: WeeklyReportItemView | PersonalWeeklyReportItem): string {
  if ('hidden' in row && row.hidden) return JSON.stringify(['hidden', row.minutes])
  const workItemId = 'workItemId' in row ? row.workItemId : 'id' in row ? row.id : ''
  return JSON.stringify([workItemId, row.key ?? '', row.title, row.plannedEndDate ?? '', row.minutes])
}

/**
 * Tells whether a Team already holds a weekly report with the content of a request.
 *
 * @param stored - The Team's latest submitted version.
 * @param request - Submission built from what the member sees now.
 * @param shown - Report facts the request was built from, with the Work Item titles and dates.
 * @param answeredProjectIds - Projects whose questions the member is asked now; stored answers of
 *   other Projects are left out of the comparison. Absent compares every stored answer.
 * @returns Whether both say the same.
 */
export function sameSubmissionContent(
  stored: WeeklyReportSubmission,
  request: SubmitWeeklyReportRequest,
  shown: PersonalWeeklyReport,
  answeredProjectIds?: ReadonlySet<string>,
): boolean {
  const unresolved = new Set(shown.time.flatMap((row) => row.unresolved ? [row.workItemId] : []))
  // A row the Team did store still counts, so a Work Item only not named here is compared as usual.
  const storedTimeIds = new Set(stored.time.flatMap((row) => 'workItemId' in row ? [row.workItemId] : []))
  /**
   * Writes indirect time rows as one order-free text, so stored and sent rows compare as sets.
   *
   * @param rows - Indirect time rows.
   * @returns Sorted category and minutes pairs.
   */
  const indirect = (rows: ReadonlyArray<{ category: string; minutes: number }>) =>
    rows.map((row) => `${row.category}:${row.minutes}`).sort().join(',')
  return stored.totalMinutes === request.totalMinutes &&
    stored.timeIsPartial === request.timeIsPartial &&
    stored.notes.issues === request.notes.issues &&
    stored.notes.reflection === request.notes.reflection &&
    // The server leaves out a Work Item it cannot find, such as one deleted, so such a row never
    // counts as a change once the rest was submitted.
    rowsText(stored.time) === rowsText(request.time.filter((row) => !unresolved.has(row.workItemId) || storedTimeIds.has(row.workItemId))) &&
    indirect(stored.indirectTime) === indirect(request.indirectTime ?? []) &&
    sameProjectAnswers(
      // A Project the member no longer answers for, such as one they left, is not asked again, so
      // its stored answers stay in the earlier versions and do not make the week look changed.
      answeredProjectIds ? stored.projectAnswers.filter((answers) => answeredProjectIds.has(answers.projectId)) : stored.projectAnswers,
      request.projectAnswers ?? [],
    ) &&
    (['completed', 'started', 'overdue', 'upcoming'] as const).every((section) =>
      rowsText(stored.sections[section]) === rowsText(request.sections[section]) &&
      stored.sections[section].map(sectionRowText).sort().join('\n') === shown[section].map(sectionRowText).sort().join('\n'))
}

/**
 * Tells whether every Team the member records time in holds the week's report as on screen. A
 * Team whose report could not be read counts as not holding it, so a failed read never shows the
 * week as submitted.
 *
 * @param week - The member's week.
 * @param plan - What a press of submit would send now.
 * @returns Whether the report is submitted to every Team.
 */
export function isMyWeekReportSubmitted(week: MyWeek, plan: MyWeekSubmissionPlan): boolean {
  if (plan.reports.length > 0 || plan.unreadTeamIds.length > 0 || plan.answerProblems.length > 0) return false
  const recordable = week.teams.filter((team) => team.canRecordTime)
  return recordable.length > 0 &&
    recordable.every((team) => team.report?.status === 'loaded' && team.report.report.submissionCount > 0)
}
